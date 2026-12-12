/**
 * Local development only: mint an Auth.js session cookie for an existing user, so signed-in
 * pages can be viewed and screenshotted without going through GitHub.
 *
 *   DEV_AUTH_SECRET=<random> npx tsx scripts/dev-session.ts <user name or email>
 *
 * The dev server must run with AUTH_SECRET=$DEV_AUTH_SECRET. The script refuses to sign with
 * the AUTH_SECRET from .env (production's), so a minted cookie never works on the live site.
 * Prints `authjs.session-token=<jwt>` for a browser cookie on http://localhost.
 */
import "dotenv/config";
import { encode } from "@auth/core/jwt";
import { db } from "../src/lib/db";

async function main() {
  const who = process.argv[2];
  const secret = process.env.DEV_AUTH_SECRET;
  if (!who || !secret) throw new Error("usage: DEV_AUTH_SECRET=<random> tsx scripts/dev-session.ts <user name or email>");
  if (secret === process.env.AUTH_SECRET) throw new Error("DEV_AUTH_SECRET must differ from AUTH_SECRET (production)");
  if (process.env.NODE_ENV === "production") throw new Error("not in production");

  const user = await db.user.findFirstOrThrow({ where: { OR: [{ name: who }, { email: who }] } });
  const salt = "authjs.session-token";
  const token = await encode({
    salt,
    secret,
    maxAge: 60 * 60 * 8,
    token: { sub: user.id, uid: user.id, name: user.name, email: user.email, picture: user.image },
  });
  console.log(`${salt}=${token}`);
}

main().finally(() => db.$disconnect());
