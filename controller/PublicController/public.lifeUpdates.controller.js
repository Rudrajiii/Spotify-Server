const LifeUpdate = require("../../models/lifeUpdates");
const crypto = require("crypto");
const storage = require("node-persist");
const initializeStorage = require("../../config/storage-config");
const nodecache = require("node-cache");
const isProduction = process.env.PRODUCTION === 'true';
require("dotenv").config();


const MEM_CACHE = new nodecache({
  stdTTL:300,
  checkperiod:60,
  maxKeys:100,
  useClones:false,
  deleteOnExpire:true,
  enableLegacyCallbacks:false
})

const CACHE_KEYS = {
  ETAG: 'life-updates-etag',
  DATA: 'life-updates-data',
  LAST_UPDATED: 'life-updates-last-updated'
}

let cacheStats = {
  memoryHits: 0,
  persistentHits: 0,
  dbHits: 0,
  errors: 0
};

/**
 * @use {node-persist} for caching
 * @function {initializeStorage}
 * @description Initialize persistent storage for caching
 */
initializeStorage();

async function handleGetLifeUpdates(req, res) {
  const startTime = Date.now();
  const workerId = process.env.WORKER_ID || 'single';
  try {
    /**
     * @etag {caching mechanism both in client and server side}
     * @use ETag and If-None-Match headers for efficient caching
     * @description Reduce database load and improve response times
     * @flow
     * 1. Client sends request with If-None-Match header
     * 2. Server checks cached ETag
     * 3. If match, return 304 Not Modified - 0 database call
     * 4. If no match, fetch from DB, generate new ETag, cache it, and send data to client
     * 5. Client caches response with new ETag
     * 6. Subsequent requests use If-None-Match to validate cache
     * @benefits
     * - Reduces database load
     * - Improves response times for clients
     * - Saves bandwidth by avoiding sending unchanged data
     * @note ETag is based on content hash and last update time
     */
    
    const clientETag = req.headers["if-none-match"];
    

    // ✅ LEVEL 1: Check in-memory cache first (fastest - 2-5ms)
    let cachedETag = MEM_CACHE.get(CACHE_KEYS.ETAG);
    let cachedData = MEM_CACHE.get(CACHE_KEYS.DATA);

    if(cachedETag && cachedData){
      console.log(`[WORKER ${workerId}] Memory cache HIT`);
      cacheStats.memoryHits++;

      // ✅ ETag validation - return 304 if client has current version
      if (clientETag === cachedETag) {
        const responseTime = Date.now() - startTime;
        res.set({
          'ETag': cachedETag,
          'X-Cache': 'MEMORY-HIT-304',
          'X-Worker-ID': workerId,
          'X-Response-Time': `${responseTime}ms`,
          'Access-Control-Expose-Headers': 'ETag, X-Cache, X-Response-Time'
        });
        return res.status(304).end();
      }

      // ✅ Serve cached data
      const responseTime = Date.now() - startTime;
      res.set({
        ETag: cachedETag,
        "Cache-Control": "private, must-revalidate, max-age=0",
        "Access-Control-Expose-Headers": "ETag, X-Cache, X-Response-Time",
        "X-Cache": "MEMORY-HIT",
        "X-Worker-ID": workerId,
        "X-Response-Time": `${responseTime}ms`
      });

      console.log(`[WORKER ${workerId}] Served from memory cache | ${cachedData.length} records | ${responseTime}ms`);
      return res.json(cachedData);
    }

    // ✅ LEVEL 2: Check persistent storage (fast - 10-50ms)
    console.log(`[WORKER ${workerId}] Memory cache MISS, checking persistent storage...`);
    // const cachedETag = await storage.getItem("lifeUpdates:etag");
    // const cachedData = await storage.getItem("lifeUpdates:data");

    let persistentETag = null;
    let persistentData = null;

    try{
      const [etagResult, dataResult] = await Promise.allSettled([
        storage.getItem("lifeUpdates:etag"),
        storage.getItem("lifeUpdates:data")
      ]);

      if (etagResult.status === "fulfilled" && etagResult.value) {
        persistentETag = etagResult.value;
      }

      if (dataResult.status === "fulfilled" && dataResult.value) {
        persistentData = dataResult.value;
      }

      // ✅ Promote to memory cache if found
      if(persistentETag && persistentData){
        MEM_CACHE.set(CACHE_KEYS.ETAG, persistentETag);
        MEM_CACHE.set(CACHE_KEYS.DATA, persistentData);
        console.log(`[WORKER ${workerId}] Promoted persistent cache to memory`);
        cacheStats.persistentHits++;

        // ✅ ETag validation
        if (clientETag === persistentETag) {
          const responseTime = Date.now() - startTime;
          res.set({
            'ETag': persistentETag,
            'X-Cache': 'PERSISTENT-HIT-304',
            'X-Worker-ID': workerId,
            'X-Response-Time': `${responseTime}ms`,
            'Access-Control-Expose-Headers': 'ETag, X-Cache, X-Response-Time'
          });
          return res.status(304).end();
        }

        // ✅ Serve persistent cached data
        const responseTime = Date.now() - startTime;
        res.set({
          ETag: persistentETag,
          "Cache-Control": "private, must-revalidate, max-age=0",
          "Access-Control-Expose-Headers": "ETag, X-Cache, X-Response-Time",
          "X-Cache": "PERSISTENT-HIT",
          "X-Worker-ID": workerId,
          "X-Response-Time": `${responseTime}ms`
        });

        console.log(`[WORKER ${workerId}] Served from persistent cache | ${persistentData.length} records | ${responseTime}ms`);
        return res.json(persistentData);
      }

    }catch(storageError){
      console.warn(`[WORKER ${workerId}] Persistent storage error:`, storageError.message);
      cacheStats.errors++;
    }

    // ✅ LEVEL 3: Database query (slowest - 100-500ms)
    console.log(`[WORKER ${workerId}] All caches MISS, querying database...`);
    cacheStats.dbHits++;

    let updates;
    try{
      // ✅ Database query with timeout and optimizations
      updates = await Promise.race([
        LifeUpdate.find()
          .sort({ updateNumber: 1 })
          .lean() // Better performance
          .maxTimeMS(5000), // 5 second timeout
        new Promise((_, reject) => 
          setTimeout(() => reject(new Error('Database query timeout')), 5000)
        )
      ]);
    }catch(dbError){
      console.error(`[WORKER ${workerId}] Database query failed:`, dbError.message);
      
      // ✅ Fallback to stale cache if database fails
      if (persistentData) {
        console.warn(`[WORKER ${workerId}] Serving stale persistent cache due to DB error`);
        const responseTime = Date.now() - startTime;
        res.set({
          ETag: persistentETag,
          "Cache-Control": "private, must-revalidate, max-age=0",
          "Access-Control-Expose-Headers": "ETag, X-Cache, X-Response-Time",
          "X-Cache": "STALE-PERSISTENT",
          "X-Worker-ID": workerId,
          "X-Response-Time": `${responseTime}ms`
        });
        return res.json(persistentData);
      }
      throw dbError;
    }

    // ✅ Process database results
    const formattedUpdates = updates.map((update) => ({
      id: update.updateNumber,
      text: update.text,
      updatedAt: update.updatedAt,
    }));

    // ✅ Generate new ETag
    const contentString = JSON.stringify(formattedUpdates);
    const newEtag = `"${crypto
      .createHash("md5")
      .update(contentString)
      .digest("hex")}"`;

    // ✅ Update all cache levels immediately for next requests
    MEM_CACHE.set(CACHE_KEYS.ETAG, newEtag);
    MEM_CACHE.set(CACHE_KEYS.DATA, formattedUpdates);
    MEM_CACHE.set(CACHE_KEYS.LAST_UPDATED, new Date().toISOString());
    // if (cachedETag && clientETag === cachedETag) {
    //   return res.status(304).end();
    // }

    // const updates = await LifeUpdate.find().sort({ updateNumber: 1 });
    // const formattedUpdates = updates.map((update) => ({
    //   id: update.updateNumber,
    //   text: update.text,
    //   updatedAt: update.updatedAt,
    // }));

    // const contentString = JSON.stringify(formattedUpdates);
    // const newEtag = `"${crypto
    //   .createHash("md5")
    //   .update(contentString)
    //   .digest("hex")}"`;

    // ✅ Update persistent cache asynchronously (non-blocking)
    setImmediate(async () => {
      try {
        await Promise.allSettled([
          storage.setItem("lifeUpdates:etag", newEtag),
          storage.setItem("lifeUpdates:data", formattedUpdates),
          storage.setItem("lifeUpdates:lastUpdated", new Date().toISOString())
        ]);
        console.log(`[WORKER ${workerId}] Updated persistent cache asynchronously`);
      } catch (cacheError) {
        console.error(`[WORKER ${workerId}] Failed to update persistent cache:`, cacheError.message);
        cacheStats.errors++;
      }
    });

    const responseTime = Date.now() - startTime;
    console.log(`[WORKER ${workerId}] Database query complete | ${formattedUpdates.length} records | ${responseTime}ms`);

    res.set({
      ETag: newEtag,
      "Cache-Control": "private, must-revalidate, max-age=0",
      "Access-Control-Expose-Headers": "ETag, X-Cache, X-Response-Time",
      "X-Cache": "DB-HIT",
      "X-Worker-ID": workerId,
      "X-Response-Time": `${responseTime}ms`
    });

    res.json(formattedUpdates);
  } catch (error) {
    const responseTime = Date.now() - startTime;
    console.error(`[WORKER ${workerId}] Life updates error:`, {
      message: error.message,
      responseTime: `${responseTime}ms`,
      timestamp: new Date().toISOString()
    });

    cacheStats.errors++;
    
    res.status(500).json({ 
      msg: "Failed to fetch life updates",
      error: isProduction ? "Internal server error" : error.message,
      workerId: workerId,
      responseTime: `${responseTime}ms`
    });
  }
}

const invalidateLifeUpdatesCache = async () => {
  const workerId = process.env.WORKER_ID || 'single';
  try{
    // Clear memory cache
    const deletedKeys = MEM_CACHE.del([CACHE_KEYS.ETAG, CACHE_KEYS.DATA, CACHE_KEYS.LAST_UPDATED]);
    console.log(`[WORKER ${workerId}] Cleared ${deletedKeys} memory cache keys`);

    // Clear persistent cache
    await Promise.allSettled([
      storage.removeItem("lifeUpdates:etag"),
      storage.removeItem("lifeUpdates:data"),
      storage.removeItem("lifeUpdates:lastUpdated")
    ]);
    console.log(`[WORKER ${workerId}] Cleared persistent cache`);

    // Reset stats
    cacheStats = {
      memoryHits: 0,
      persistentHits: 0,
      dbHits: 0,
      errors: 0
    };

    return { 
      success: true, 
      message: 'All caches invalidated successfully',
      worker: workerId
    };
  }catch(error){
    console.error(`[WORKER ${workerId}] Cache invalidation error:`, error.message);
    return { 
      success: false, 
      error: error.message,
      worker: workerId
    };
  }
  // await storage.removeItem("lifeUpdates:etag");
  // await storage.removeItem("lifeUpdates:data");
  // await storage.removeItem("lifeUpdates:lastUpdated");
};

const handleHealthCheck = async (_, res) => {
  const workerId = process.env.WORKER_ID || "single";
  const memoryUsage = process.memoryUsage();
  const nodeCacheStats = MEM_CACHE.getStats();
  const cacheKeys = MEM_CACHE.keys();

  // ✅ Calculate cache effectiveness
  const totalCacheRequests = cacheStats.memoryHits + cacheStats.persistentHits + cacheStats.dbHits;
  const cacheHitRate = totalCacheRequests > 0 
    ? ((cacheStats.memoryHits + cacheStats.persistentHits) / totalCacheRequests * 100).toFixed(2) 
    : 0;
  
  res.status(200).json({
    status: "OK",
    timestamp: new Date().toISOString(),
    worker: {
      id: workerId,
      pid: process.pid,
      uptime: `${Math.round(process.uptime())}s`
    },
    memory: {
      heapUsed: `${Math.round(memoryUsage.heapUsed / 1024 / 1024)}MB`,
      heapTotal: `${Math.round(memoryUsage.heapTotal / 1024 / 1024)}MB`,
      external: `${Math.round(memoryUsage.external / 1024 / 1024)}MB`,
      rss: `${Math.round(memoryUsage.rss / 1024 / 1024)}MB`
    },
    environment: isProduction ? "Production" : "Development",
    cache: {
      performance: {
        memoryHits: cacheStats.memoryHits,
        persistentHits: cacheStats.persistentHits,
        dbHits: cacheStats.dbHits,
        errors: cacheStats.errors,
        hitRate: `${cacheHitRate}%`,
        totalRequests: totalCacheRequests
      },
      nodeCache: {
        keys: nodeCacheStats.keys,
        hits: nodeCacheStats.hits,
        misses: nodeCacheStats.misses,
        hitRate: nodeCacheStats.hits > 0 
          ? `${(nodeCacheStats.hits / (nodeCacheStats.hits + nodeCacheStats.misses) * 100).toFixed(2)}%` 
          : '0%'
      },
      hasData: {
        lifeUpdatesETag: cacheKeys.includes(CACHE_KEYS.ETAG),
        lifeUpdatesData: cacheKeys.includes(CACHE_KEYS.DATA),
        lastUpdated: cacheKeys.includes(CACHE_KEYS.LAST_UPDATED)
      }
    }
  });
};

// ✅ Get detailed cache statistics
const getCacheStats = () => {
  const nodeCacheStats = MEM_CACHE.getStats();
  const cacheKeys = MEM_CACHE.keys();
  const totalRequests = cacheStats.memoryHits + cacheStats.persistentHits + cacheStats.dbHits;
  
  return {
    performance: {
      memoryHits: cacheStats.memoryHits,
      persistentHits: cacheStats.persistentHits,
      dbHits: cacheStats.dbHits,
      errors: cacheStats.errors,
      totalRequests,
      hitRate: totalRequests > 0 
        ? ((cacheStats.memoryHits + cacheStats.persistentHits) / totalRequests * 100).toFixed(2) + '%'
        : '0%'
    },
    nodeCache: {
      totalKeys: cacheKeys.length,
      hits: nodeCacheStats.hits,
      misses: nodeCacheStats.misses,
      hitRate: nodeCacheStats.hits > 0 
        ? ((nodeCacheStats.hits / (nodeCacheStats.hits + nodeCacheStats.misses)) * 100).toFixed(2) + '%'
        : '0%'
    },
    keys: {
      hasETag: cacheKeys.includes(CACHE_KEYS.ETAG),
      hasData: cacheKeys.includes(CACHE_KEYS.DATA),
      hasLastUpdated: cacheKeys.includes(CACHE_KEYS.LAST_UPDATED)
    }
  };
};


module.exports = {
  handleGetLifeUpdates,
  invalidateLifeUpdatesCache,
  handleHealthCheck,
  getCacheStats
};