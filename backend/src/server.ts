import app from './app';
import { testConnection } from './config/database';
import { connectRedis } from './config/redis';
import { initDatabase } from './config/initDatabase';
import logger, { flushLogger } from './utils/logger';
import { safeError } from './utils/logSanitizer';
import dotenv from 'dotenv';
import fs from 'fs';

dotenv.config();

const PORT = parseInt(process.env.PORT || '5000', 10);

/**
 * Start the server
 */
async function startServer() {
  try {
    logger.info('🔄 Starting server initialization...');

    // Test database connection
    logger.info('🔌 Testing database connection...');
    const dbConnected = await testConnection();
    if (!dbConnected) {
      throw new Error('Database connection failed');
    }
    logger.info('✅ Database connection verified');

    // Initialize database tables (auto-create if not exist)
    logger.info('📊 Initializing database schema...');
    await initDatabase();
    logger.info('✅ Database initialization complete');

    // Connect to Redis
    logger.info('🔌 Connecting to Redis...');
    await connectRedis().catch(err => {
      logger.warn('⚠️  Redis connection failed (optional):', err.message);
      logger.info('📝 App will continue without Redis cache');
    });

    // Create logs directory if it doesn't exist
    if (!fs.existsSync('./logs')) {
      fs.mkdirSync('./logs');
    }

    // Start HTTP server
    logger.info(`🎯 Starting HTTP server on 0.0.0.0:${PORT}...`);
    app.listen(PORT, '0.0.0.0', () => {
      logger.info(`🚀 Server is running on port ${PORT}`);
      logger.info(`🌍 Environment: ${process.env.NODE_ENV || 'development'}`);
      logger.info(`📡 API Base URL: http://0.0.0.0:${PORT}/api/${process.env.API_VERSION || 'v1'}`);
    });
  } catch (error) {
    await fatal('server_start_failed', error);
  }
}

// Erreur fatale : journaliser (sans donnée sensible), vider les transports, puis quitter.
let fatalInProgress = false;
async function fatal(event: string, err: unknown): Promise<void> {
  if (fatalInProgress) return;
  fatalInProgress = true;
  logger.error(event, { action: event, ...safeError(err) });
  await flushLogger();
  process.exit(1);
}

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason) => {
  void fatal('unhandled_rejection', reason);
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  void fatal('uncaught_exception', error);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  logger.info('SIGTERM signal received: closing HTTP server');
  process.exit(0);
});

process.on('SIGINT', () => {
  logger.info('SIGINT signal received: closing HTTP server');
  process.exit(0);
});

// Start the server
startServer();
