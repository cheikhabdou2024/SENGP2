import { languageMiddleware } from './i18n';
import express, { Application } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import dotenv from 'dotenv';
import path from 'path';
import { ErrorMiddleware } from './middlewares/error.middleware';
import { RateLimitMiddleware } from './middlewares/rateLimit.middleware';
import logger from './utils/logger';
import pool from './config/database';
import { resolveAllowedOrigins, isOriginAllowed } from './config/cors';

// Import routes
import authRoutes from './routes/auth.routes';
import userRoutes from './routes/user.routes';
import missionRoutes from './routes/mission.routes';
import tripRoutes from './routes/trip.routes';
import paymentRoutes from './routes/payment.routes';
import notificationRoutes from './routes/notification.routes';
import claimRoutes from './routes/claim.routes';
import walletRoutes from './routes/wallet.routes';
import withdrawalRoutes from './routes/withdrawal.routes';
import adminRoutes from './routes/admin.routes';
import publicRoutes from './routes/public.routes';
import uploadRoutes from './routes/upload.routes';
import surveyRoutes from './survey/routes';
import { PublicController } from './controllers/public.controller';

dotenv.config();

const app: Application = express();

// Behind App Runner's proxy: trust the first hop so X-Forwarded-For / rate
// limiting and client IPs are handled correctly.
app.set('trust proxy', 1);

// Security Middleware
app.use(helmet());

// Parse CORS origins (support multiple origins separated by comma)
const allowedOrigins = resolveAllowedOrigins(process.env.FRONTEND_URL, process.env.NODE_ENV);

app.use(cors({
  origin: (origin, callback) => {
    // Requests with no Origin header (native apps, curl, server-to-server webhooks) pass.
    if (!origin) return callback(null, true);
    // A disallowed origin simply gets no CORS headers, so the browser blocks it.
    callback(null, isOriginAllowed(origin, allowedOrigins));
  },
  credentials: true,
}));

// Body Parser Middleware
// Capture the raw body so payment-provider webhooks can verify HMAC signatures.
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      (req as any).rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Compression Middleware
app.use(compression());

// Langue demandee (en-tete Accept-Language) : traduit les messages d'erreur et les notifications
app.use(languageMiddleware);

// Logging Middleware
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan('combined', {
    stream: {
      write: (message: string) => logger.info(message.trim()),
    },
  }));
}

// Public, read-only tracking — mounted BEFORE the strict API limiter, with its
// own generous limiter (recipients share carrier IPs + pages auto-refresh).
const apiVersionPublic = process.env.API_VERSION || 'v1';
app.use(`/api/${apiVersionPublic}/public`, RateLimitMiddleware.publicTracking, publicRoutes);
app.get('/t/:token', PublicController.trackPage);
app.get('/d/:token', PublicController.deliveryPage);
app.get('/q/:token', PublicController.recipientQrPage);

// Payment provider redirect landing pages (success / error).
app.get('/payment-success', PublicController.paymentResultPage(true));
app.get('/payment-error', PublicController.paymentResultPage(false));

// Rate Limiting (strict) for the rest of the API
app.use('/api/', RateLimitMiddleware.general);

// Root Route - API Info
app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'SEN GP API - Bienvenue sur l\'API de livraison collaborative',
    version: process.env.API_VERSION || 'v1',
    status: 'operational',
    endpoints: {
      health: '/health',
      api: `/api/${process.env.API_VERSION || 'v1'}`,
      auth: {
        register: `/api/${process.env.API_VERSION || 'v1'}/auth/register`,
        login: `/api/${process.env.API_VERSION || 'v1'}/auth/login`,
      },
      resources: {
        missions: `/api/${process.env.API_VERSION || 'v1'}/missions`,
        trips: `/api/${process.env.API_VERSION || 'v1'}/trips`,
        users: `/api/${process.env.API_VERSION || 'v1'}/users`,
        payments: `/api/${process.env.API_VERSION || 'v1'}/payments`,
        notifications: `/api/${process.env.API_VERSION || 'v1'}/notifications`,
        claims: `/api/${process.env.API_VERSION || 'v1'}/claims`,
      },
    },
    documentation: 'https://github.com/sengp/api-docs',
    timestamp: new Date().toISOString(),
  });
});

// Health Check
app.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Server is running',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// Readiness: the instance can serve traffic only if the database answers.
// /health stays a pure liveness probe (no dependency), this one is for monitors and runbooks.
app.get('/health/ready', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.status(200).json({ success: true, database: 'up' });
  } catch (error) {
    logger.error('Readiness check failed:', error);
    res.status(503).json({ success: false, database: 'down' });
  }
});

// API Routes
const apiVersion = process.env.API_VERSION || 'v1';
app.use(`/api/${apiVersion}/auth`, authRoutes);
app.use(`/api/${apiVersion}/users`, userRoutes);
app.use(`/api/${apiVersion}/missions`, missionRoutes);
app.use(`/api/${apiVersion}/trips`, tripRoutes);
app.use(`/api/${apiVersion}/payments`, paymentRoutes);
app.use(`/api/${apiVersion}/notifications`, notificationRoutes);
app.use(`/api/${apiVersion}/claims`, claimRoutes);
app.use(`/api/${apiVersion}/wallet`, walletRoutes);
app.use(`/api/${apiVersion}/withdrawals`, withdrawalRoutes);
app.use(`/api/${apiVersion}/admin`, adminRoutes);
app.use(`/api/${apiVersion}/uploads`, uploadRoutes);
// SEN GP Survey : module isolé (schéma, pool, secret et jetons propres). Désactivé (503) tant que non configuré.
app.use(`/api/${apiVersion}/survey`, surveyRoutes);

// Serve static frontend files in production
if (process.env.NODE_ENV === 'production') {
  // Serve static files from www directory (frontend build)
  const wwwPath = path.join(__dirname, '../../www');
  app.use(express.static(wwwPath));

  // Handle client-side routing - serve index.html for all non-API routes
  app.get('*', (req, res) => {
    // Don't serve index.html for API routes
    if (!req.path.startsWith('/api')) {
      res.sendFile(path.join(wwwPath, 'index.html'));
    } else {
      res.status(404).json({
        success: false,
        message: 'API endpoint not found',
      });
    }
  });
}

// 404 Handler (only for development or non-static routes)
if (process.env.NODE_ENV !== 'production') {
  app.use(ErrorMiddleware.notFound);
}

// Global Error Handler
app.use(ErrorMiddleware.handle);

export default app;
