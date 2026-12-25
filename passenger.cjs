// Loader CommonJS untuk DirectAdmin / cPanel Node.js Selector (Phusion Passenger / LiteSpeed).
// Mengaktifkan HTTP healthcheck minimal agar panel & UptimeRobot bisa menjaga bot tetap hidup.
process.env.ENABLE_HEALTH_SERVER = process.env.ENABLE_HEALTH_SERVER || 'true';

import('./src/baileys.js').catch((err) => {
  console.error('[passenger] gagal menyalakan bot:', err);
  process.exit(1);
});
