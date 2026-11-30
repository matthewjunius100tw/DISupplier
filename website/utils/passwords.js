const crypto = require('node:crypto');

// Hash a password with scrypt and a random salt.
// Stored format: scrypt$<salt>$<hash>
function hashPassword(password) {

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');

    return 'scrypt$' + salt + '$' + hash;
}

// Check a password against the value stored in users.password.
// The demo users created by etl.sql still store plain text ("Demo123!"),
// so plain text is compared directly; hashed values are checked with scrypt.
function verifyPassword(password, stored) {

    if (typeof password !== 'string' || typeof stored !== 'string') {
        return false;
    }

    // Plain-text password (demo data)
    if (!stored.startsWith('scrypt$')) {

        const given = Buffer.from(password);
        const saved = Buffer.from(stored);

        return given.length === saved.length &&
            crypto.timingSafeEqual(given, saved);
    }

    // Hashed password: scrypt$<salt>$<hash>
    const parts = stored.split('$');

    if (parts.length !== 3) {
        return false;
    }

    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(password, parts[1], expected.length);

    return actual.length === expected.length &&
        crypto.timingSafeEqual(actual, expected);
}

module.exports = {
    hashPassword: hashPassword,
    verifyPassword: verifyPassword
};
