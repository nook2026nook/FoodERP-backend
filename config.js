require('dotenv').config();

function required(name) {
  const v = process.env[name];
  if (!v && process.env.NODE_ENV === 'production') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return v;
}

// No built-in secret outside tests: anyone could read it in the source and sign an admin token.
function jwtSecret() {
  const v = process.env.JWT_SECRET;
  if (!v && process.env.NODE_ENV !== 'test') throw new Error('Missing required environment variable: JWT_SECRET');
  // Warn only: refusing a short secret could stop a working deployment.
  if (v && v.length < 32) console.warn('JWT_SECRET is shorter than 32 characters; set a longer one');
  return v || 'test-only-secret';
}

module.exports = {
  env: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  port: parseInt(process.env.PORT || '5000', 10),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: jwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '8h',
  tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY,
  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:3000',
  adminEmail: process.env.ADMIN_EMAIL,
  adminPassword: process.env.ADMIN_PASSWORD,
  vaultPasscodeInitial: process.env.VAULT_PASSCODE_INITIAL,
  vaultTokenMinutes: parseInt(process.env.VAULT_TOKEN_MINUTES || '15', 10),
  qbo: {
    clientId: process.env.QBO_CLIENT_ID,
    clientSecret: process.env.QBO_CLIENT_SECRET,
    environment: process.env.QBO_ENVIRONMENT || 'sandbox',
    redirectUri: process.env.QBO_REDIRECT_URI || 'http://localhost:5000/api/qbo/callback',
    syncMode: process.env.QBO_SYNC_MODE || 'push',
    defaultBagPrice: parseFloat(process.env.QBO_DEFAULT_BAG_PRICE || '0') || null
  },
  // Amazon SP-API (Vendor Central). An LWA access token in x-amz-access-token is enough; no SigV4.
  amazon: {
    clientId: process.env.AMZ_LWA_CLIENT_ID,
    clientSecret: process.env.AMZ_LWA_CLIENT_SECRET,
    refreshToken: process.env.AMZ_REFRESH_TOKEN,
    endpoint: process.env.AMZ_SPAPI_ENDPOINT || 'https://sellingpartnerapi-na.amazon.com',
    retryBaseMs: parseInt(process.env.AMZ_RETRY_BASE_MS || '1000', 10)
  },
  backupRetentionDays: parseInt(process.env.BACKUP_RETENTION_DAYS || '14', 10),
  menus: [
    'dashboard', 'ingredients_hub', 'receiving', 'recipes', 'production_planning', 'production',
    'ready_to_ship', 'shipping', 'reports', 'wastage', 'recall', 'future_forecast', 'help'
  ]
};
