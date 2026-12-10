import { login, logout, whoami } from "./commands/auth.js";
import { emails } from "./commands/emails.js";
import { inapp } from "./commands/inapp.js";
import { areaOp, OP_AREAS, ops, runOp } from "./commands/ops.js";
import { otp } from "./commands/otp.js";
import { settings } from "./commands/settings.js";
import { templates } from "./commands/templates.js";
import { SilentFailure, UsageError, type Ctx } from "./context.js";
import { HELP, VERSION } from "./help.js";
import { reportError } from "./output.js";

/** Runs one command line; resolves to the exit code. Never calls process.exit. */
export async function run(argv: string[], ctx: Ctx): Promise<number> {
  const json = argv.includes("--json");
  const [cmd, sub, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    ctx.out(HELP);
    return 0;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    ctx.out(VERSION);
    return 0;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    ctx.out(HELP);
    return 0;
  }
  try {
    switch (cmd) {
      case "login":
        await login(ctx, argv.slice(1));
        break;
      case "logout":
        await logout(ctx, argv.slice(1));
        break;
      case "whoami":
        await whoami(ctx, argv.slice(1));
        break;
      case "emails":
        await emails(ctx, sub, rest);
        break;
      // The plan doc's two-minute path uses a top-level `send`.
      case "send":
        await emails(ctx, "send", argv.slice(1));
        break;
      case "otp":
        await otp(ctx, sub, rest);
        break;
      case "templates":
        await templates(ctx, sub, rest);
        break;
      case "settings":
        await settings(ctx, sub, rest);
        break;
      case "inapp":
        await inapp(ctx, sub, rest);
        break;
      case "ops":
        await ops(ctx, argv.slice(1));
        break;
      case "run":
        await runOp(ctx, argv.slice(1));
        break;
      default:
        if ((OP_AREAS as readonly string[]).includes(cmd)) {
          await areaOp(ctx, cmd, sub, rest);
          break;
        }
        throw new UsageError(`unknown command: ${cmd}`);
    }
    return 0;
  } catch (e) {
    if (e instanceof SilentFailure) return e.exitCode;
    if (e instanceof UsageError || e instanceof TypeError) {
      ctx.err(json ? JSON.stringify({ error: { code: "USAGE", message: e.message } }) : `Error: ${e.message}\nRun "onchainsuite --help" for usage.`);
      return 2;
    }
    reportError(ctx, json, e);
    return 1;
  }
}
