// Usage: npm run hash-password -- 'your long passphrase'   -> prints a bcrypt hash for ADMIN_BOOTSTRAP_PASSWORD_HASH
import bcrypt from "bcryptjs";
const pw = process.argv[2];
if (!pw || pw.length < 12) { console.error("Give a password of at least 12 characters as the first argument."); process.exit(1); }
console.log(bcrypt.hashSync(pw, 12));
