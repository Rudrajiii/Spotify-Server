const cluster = require('node:cluster');
const os = require('node:os');

require('dotenv').config();

const numCPUs = os.cpus().length;
const isProduction = process.env.PRODUCTION === 'true';

const getWorkerCount = () => {
    return isProduction ? Math.max(1 , numCPUs - 1) : 3;
}

const workerCount = getWorkerCount();
// console.log(`[${process.pid}] Starting server in ${isProduction ? 'production' : 'development'} mode with ${workerCount} worker(s)\n`);

if (cluster.isPrimary) {
    console.log(
        `[${isProduction ? 'Production' : 'Development'}][SPAWNNED TOTAL ${workerCount}][CPU_CORES ${numCPUs}] Primary Process is running`
    );

    const workers = new Map();

    for (let i = 0; i < workerCount; i++) {
        const worker = cluster.fork({
            WORKER_ID: i + 1,
            TOTAL_WORKERS: workerCount
        });
        workers.set(
            worker.id,{
                worker,
                startedAt: new Date(),
                restarts: 0,
                requestsHandled: 0,
                status: 'online' 
            }
        );

        //lets trace the worker performance
        worker.on('message', (msg) => {
                const workerStats = workers.get(worker.id);
                if (!workerStats){
                    console.error(`No stats found for worker ${worker.id} & msg : ${msg}`);
                    return;
                }
                if ( msg.type === 'requestHandled' ) {
                    workerStats.requestsHandled++;
                }else{
                    console.log(`Unknown message type from worker ${worker.id}:`, msg);
                }
        });
    }

    //now will handle worker crashes
    cluster.on("exit" , (worker , code , signal) => {
        const workerStats = workers.get(worker.id);
        const uptime = workerStats ? ((new Date() - workerStats.startedAt) / 1000).toFixed(2) : 0;
        console.log(`[${isProduction ? 'Production' : 'Development'}][WORKER ${worker.id}][EXIT][CODE ${code}][SIGNAL ${signal}][UPTIME ${uptime}s]`);

        if(workerStats){
            workerStats.status = 'exited';
            workerStats.restarts++;
            workers.delete(worker.id);

            //lets respawn the worker
            if(workerStats.restarts < 5){
                console.log(`[${isProduction ? 'Production' : 'Development'}][WORKER ${worker.id}] Restarting worker... (Attempt ${workerStats.restarts}/5)...`);

                const newWorker = cluster.fork({
                    WORKER_ID: worker.id,
                    TOTAL_WORKERS: workerCount
                });

                workers.set(newWorker.id , {
                    worker: newWorker,
                    startedAt: new Date(),
                    restarts: workerStats.restarts,
                    requestsHandled: 0,
                    status: 'online'
                });
            }else{
                console.log(`[${isProduction ? 'Production' : 'Development'}][WORKER ${worker.id}] Reached max restart attempts. Not restarting.`);
            }

        }
    });

    let statsInterval;
    // Periodic worker stats logging in development mode
    try{
        if(!isProduction){
            statsInterval = setInterval(() => {
                console.log('--- Worker Stats ---');
                workers.forEach((workerStats, workerId) => {
                    const uptime = ((new Date() - workerStats.startedAt) / 1000).toFixed(2);
                    console.log(`[WORKER ${workerId}][STATUS ${workerStats.status}][UPTIME ${uptime}s][REQUESTS_HANDLED ${workerStats.requestsHandled}][RESTARTS ${workerStats.restarts}]`);
                });
            }, 20000);
        }
    }catch(error){
        console.error('Error setting up stats interval:', error);
    }

    //Graceful shutdown
    const shutdown = (signal) => {
        console.log(`[${isProduction ? 'Production' : 'Development'}][PRIMARY][${signal}] Initiating graceful shutdown...`);

        if(statsInterval) clearInterval(statsInterval);

        // Disconnect all workers
        Object.values(cluster.workers).forEach(worker => {
            if (worker) {
                console.log(`[${isProduction ? 'Production' : 'Development'}][PRIMARY][${signal}] Disconnecting WORKER ${worker.id}...`);
                worker.disconnect();
            }
        });

        // Wait for workers to exit, then exit primary
        cluster.on('disconnect', () => {
            console.log(`[${isProduction ? 'Production' : 'Development'}][PRIMARY][${signal}] ALL Workers disconnected.`);
            process.exit(0);
        });

        // Force exit if not exited within 10 seconds
        setTimeout(() => {
            console.error(`[${isProduction ? 'Production' : 'Development'}][PRIMARY][${signal}] Forcing shutdown after timeout.`);
            process.exit(1);
        }, 10000);

        //Exit primary if all workers are dead
        let deadWorkers = 0;
        cluster.on('exit', () => {
            deadWorkers++;
            if (deadWorkers >= workerCount) {
                console.log(`[${isProduction ? 'Production' : 'Development'}][PRIMARY][${signal}] All workers exited. Primary exiting.`);
                process.exit(0);
            }
        });
    };

    process.on('SIGINT' , () => shutdown('SIGINT'));
    process.on('SIGTERM' , () => shutdown('SIGTERM'));
}else{
    const workerId = process.env.WORKER_ID || 'unknown';
    // console.log(`[${isProduction ? 'Production' : 'Development'}][WORKER ${workerId}][PID ${process.pid}] Worker starting...`);
    
    // Start the server
    require('./server.js');
    
    console.log(`[${isProduction ? 'Production' : 'Development'}][WORKER ${workerId}][PID ${process.pid}] Worker ready`);
}
