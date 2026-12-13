const fs = require('node:fs');
const path = require('node:path');

// electron-builder strips node_modules inside extraResources by default;
// copy server/node_modules explicitly so the packaged Node backend is self-contained.
exports.default = async function afterPack(context) {
  const srcModules = path.resolve(context.packager.projectDir, '..', 'server', 'node_modules');
  const destModules = path.join(context.appOutDir, 'resources', 'server', 'node_modules');
  if (!fs.existsSync(srcModules)) {
    throw new Error(`Missing server/node_modules at "${srcModules}". Run npm --prefix server install first.`);
  }

  fs.cpSync(srcModules, destModules, {
    recursive: true,
    force: true,
    filter: srcPath => {
      const norm = srcPath.replace(/\\/g, '/');
      return (
        !norm.includes('/node_modules/vitest') &&
        !norm.includes('/node_modules/@vitest') &&
        !norm.includes('/node_modules/@playwright')
      );
    }
  });

  const prismaClientPkg = path.join(destModules, '@prisma', 'client', 'package.json');
  if (!fs.existsSync(prismaClientPkg)) {
    throw new Error(`Packaged verification failed: "${prismaClientPkg}" missing after copy.`);
  }
};

