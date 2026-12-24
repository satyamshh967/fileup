#!/usr/bin/env node
/**
 * Local account maintenance for server/data/users.json.
 * Stop the signaling server before running (it keeps users in memory and
 * would overwrite the file on its next save).
 *
 *   node scripts/reset-password.js <username|email>     change password (hidden prompt)
 *   node scripts/reset-password.js --delete <username>  remove an account
 *   node scripts/reset-password.js --list               list accounts
 */

const readline = require('readline');
const authStore = require('../server/src/authStore');

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Run this in an interactive terminal so the password can be typed hidden.'));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    rl._writeToOutput = (s) => {
      if (!muted) rl.output.write(s);
      else if (s.includes('\n') || s.includes('\r')) rl.output.write('\n');
    };
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

async function main() {
  const args = process.argv.slice(2);

  if (args[0] === '--list') {
    for (const u of authStore.users.values()) console.log(`${u.username}\t${u.email}`);
    return;
  }

  if (args[0] === '--delete') {
    if (!args[1]) throw new Error('Usage: --delete <username|email>');
    console.log(`Deleted account "${authStore.deleteUser(args[1])}".`);
    return;
  }

  const target = args[0];
  if (!target) {
    throw new Error('Usage: node scripts/reset-password.js <username|email> | --delete <username> | --list');
  }
  if (!authStore.findUser(target)) throw new Error(`No account found for "${target}"`);

  const pw1 = await promptHidden('New password (min 8 chars): ');
  if (pw1.length < 8) throw new Error('Password must be at least 8 characters.');
  const pw2 = await promptHidden('Repeat new password: ');
  if (pw1 !== pw2) throw new Error('Passwords do not match.');

  const username = await authStore.setPassword(target, pw1);
  console.log(`Password updated for "${username}". Existing sessions were signed out.`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
