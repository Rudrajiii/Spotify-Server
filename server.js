const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');

const spotifyRoutes = require('./routes/spotify');
const adminRoutes = require('./routes/admin');
const publicRoutes = require('./routes/public');
const __BACKEND25xEXPRESS__ = require('./routes/__special__/entry');

const catchAllUnmatchedRouteMiddleware = require('./middlewares/catch-all-unmatched-route-middleware');
const globalErrorHandler = require('./middlewares/global-error-handler-middleware');
const adminLimiter = require('./middlewares/admin-rate-limiter-middleware');
const generateRandomReqId = require('./middlewares/generate-random-req-id-middleware');

const corsOptions = require('./Objects/cors-object');
const securityObject = require('./Objects/security-object');
const rateLimitObject = require('./Objects/rate-limit-object');
const compressionObject = require('./Objects/compression-object');

const helmet = require('helmet'); // Security middleware
const morgan = require('morgan'); // Logging middleware
const rateLimit = require('express-rate-limit'); // Rate limiting
const compression = require('compression'); // Response compression

require('./database/mongoConnection');
const { initializeDefaultUpdates } = require('./database/defaultUpdates');
const { MongooseError } = require('./ErrorTypes/AppErrors');
require('dotenv').config();

const app = express();
const isProduction = process.env.PRODUCTION === 'true';
const workerId = process.env.WORKER_ID || "single";

/**
 * @middleware {trust-proxy}
 * @description Enable trust proxy for production deployment
 * @note Required for accurate IP detection behind Render's reverse proxy
 */
// isProduction ? app.set('trust proxy', 1) : app.set('trust proxy', 0);

/**
 * @security {helmet}
 * @description Security middleware for setting various HTTP headers
 */
app.use(helmet(securityObject));

/**
 * @compression {compression}
 * @description Compress response bodies for better performance
 * @note Exclude SSE routes to prevent buffering issues
 */
app.use(compression(compressionObject));

/**
 * @logging {morgan}
 * @description HTTP request logger middleware
 */
app.use(morgan(isProduction ? 'combined' : 'dev'));

/**
 * @rateLimit {rateLimit}
 * @description Rate limiting to prevent abuse
 */
// app.use(['/api','/public'] , rateLimit(rateLimitObject));

/**
 * @all {middlewares}
 * @cors setup
 */
app.use(cors(corsOptions));

/**
 * @requestSizeLimit {express.json}
 * @description Limit request body size to prevent large payload attacks
 */
app.use(express.json({ limit: '10mb' })); 

/**
 * @requestId {middleware}
 * @description Add unique request ID for tracking
 */
app.use(generateRandomReqId);

// add worker identifier to each request for tracing in logs
app.use((req, res, next) => {
  const startTime = Date.now();
  
  // ✅ Add worker ID to request and response headers
  req.workerId = workerId;
  res.setHeader('X-Worker-ID', workerId);
  
  // Track when response finishes
  res.on('finish', () => {
    const responseTime = Date.now() - startTime;
    
    const message = { 
      type: 'requestHandled',
      workerId: process.env.WORKER_ID || workerId,
      method: req.method,
      url: req.url,
      statusCode: res.statusCode,
      responseTime,
      timestamp: new Date().toISOString()
    };
    
    // console.log(`[DEBUG] Worker ${workerId} sending message:`, JSON.stringify(message));
    if(process.send) process.send(message);
  });
  
  next();
});


/**
 * @defaultUpdates {initializeDefaultUpdates}
 * @description Initializes default life updates if none exist
 */
mongoose.connection.once('open', initializeDefaultUpdates);

/**
 * @routes {all routers}
 * @spotify {spotifyRoutes}
 * @description Routes for Spotify-related functionality
 * @admin {adminRoutes}
 * @description Routes for Admin-related functionality
 * @public {publicRoutes}
 * @description Routes for Public access functionality - no authentication required
 */

app.use('/api', spotifyRoutes);
/**
 * @adminRateLimit {rateLimit}
 * @description Stricter rate limiting for admin routes
 */
app.use('/admin', adminLimiter, adminRoutes);
app.use("/public" , publicRoutes);


/**
 * @specialRoute {__BACKEND25xEXPRESS__}
 * @description basic entry description route
 */
app.use("/" , __BACKEND25xEXPRESS__);

/**
 * @globalErrorHandler {middleware}
 * @description Global error handling middleware
 */
app.use(globalErrorHandler);

/**
 * @catchAllUnmatchedRouteMiddleware {catchAllUnmatchedRouteMiddleware}
 * @description Middleware to handle unmatched routes
 * @note This should be the last middleware to ensure all routes are checked first
 */
app.use(catchAllUnmatchedRouteMiddleware);

const port = process.env.PORT || 4000;
const server = app.listen(port, () => {
  console.log(`==> Worker Server running on http://localhost:${port}`);
  console.log(`==> Environment: ${process.env.PRODUCTION === 'true' ? 'Production' : 'Development'}`);
  console.log(`==> Health check: http://localhost:${port}/public/health`);
});

const shutdown = async (signal) => {
  console.log(
    `WORKER ${workerId} received ${signal} signal, shutting down...`
  );

  server.close(async (err) => {
    if (err) {
      console.error('Error during server shutdown:', err);
      process.exit(1);
    }
    console.log(`WORKER ${workerId} closed out remaining connections.`);
    const isProduction = process.env.PRODUCTION === "true";
    try{
      await mongoose.connection.close();
      console.log('==> MongoDB connection closed');
      process.exit(0);
    } catch (error) {
      const dbError = new MongooseError(
        isProduction ? "Internal Server Error" : error.message,
        { details: isProduction ? null : error.stack }
      );
      console.error("Error during MongoDB disconnection:", dbError);
      process.exit(1);
    }
  });

  //force shutdown after 5 seconds
  const shutdownTimer = setTimeout(() => {
      console.error('Forcing shutdown after timeout');
      process.exit(1);
    }, 5000);
  
  server.on('close', () => {
    clearTimeout(shutdownTimer);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  console.error(`Worker ${workerId} uncaught exception:`, err);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error(`Worker ${workerId} unhandled rejection at:`, promise, 'reason:', reason);
  process.exit(1);
});

module.exports = app;
