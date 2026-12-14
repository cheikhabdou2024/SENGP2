import express, { Application } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import dotenv from 'dotenv';
import path from 'path';
import { ErrorMiddleware } from './middlewares/error.middleware';
import { RateLimitMiddleware } from './middlewares/rateLimit.middleware';
import { requestContext } from './middlewares/requestContext.middleware';
import { accessLog } from './middlewares/accessLog.middleware';
import { resolveAllowedOrigins, isOriginAllowed } from './config/cors';

// Import routes
import authRoutes from './routes/auth.routes';
import userRoutes from './routes/user.routes';
import missionRoutes from './routes/mission.routes';
import tripRoutes from './routes/trip.routes';
import paymentRoutes from './routes/payment.routes';
import notificationRoutes from './routes/notification.routes';
import claimRoutes from './routes/claim.routes';

dotenv.config();

const app: Application = express();

// Security Middleware
app.use(helmet());

// Identifiant de corrélation de chaque requête (X-Request-Id), repris dans tous les journaux
app.use(requestContext);

// Parse CORS origins (support multiple origins separated by comma)
const allowedOrigins = resolveAllowedOrigins(process.env.FRONTEND_URL, process.env.NODE_ENV);

app.use(cors({
  origin: (origin, callback) => {
    // Requests with no Origin header (native apps, curl, server-to-server) pass.
    if (!origin) return callback(null, true);

    // A disallowed origin simply gets no CORS headers, so the browser blocks it.
    callback(null, isOriginAllowed(origin, allowedOrigins));
  },
  credentials: true,
}));

// Body Parser Middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Compression Middleware
app.use(compression());

// Logging Middleware
if (process.env.NODE_ENV !== 'test') {
  app.use(accessLog());
}

// Rate Limiting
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

// API Routes
const apiVersion = process.env.API_VERSION || 'v1';
app.use(`/api/${apiVersion}/auth`, authRoutes);
app.use(`/api/${apiVersion}/users`, userRoutes);
app.use(`/api/${apiVersion}/missions`, missionRoutes);
app.use(`/api/${apiVersion}/trips`, tripRoutes);
app.use(`/api/${apiVersion}/payments`, paymentRoutes);
app.use(`/api/${apiVersion}/notifications`, notificationRoutes);
app.use(`/api/${apiVersion}/claims`, claimRoutes);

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
