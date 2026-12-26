/**
 * Stands in for the `electron` module during integration checks.
 *
 * The main-process modules reach for `app.getPath('userData')` to locate the
 * database. Aliasing the module to this stub points them at a throwaway
 * directory, so a check can never read or write the real user's recordings.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const paths = {
  userData: fs.mkdtempSync(path.join(os.tmpdir(), 'replay-stub-')),
};

exports.app = {
  getPath: (name) => paths[name] ?? paths.userData,
  setPath: (name, value) => { paths[name] = value; },
};

// Reversible stand-in for the OS keychain; only needs to differ from the input.
const flip = (buffer) => Buffer.from(buffer.map((byte) => byte ^ 0xff));
exports.safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => flip(Buffer.from(text, 'utf8')),
  decryptString: (buffer) => flip(buffer).toString('utf8'),
};
