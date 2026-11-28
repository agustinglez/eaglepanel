import { phpExtensionSchema, phpVersionSchema, WEBMAIL_PHP_VERSION, type PhpExtensionsDto, type PhpVersionsDto } from "@eaglepanel/shared";
import { eq } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AgentClient } from "./agent-client";
import type { Db } from "./db";
import { settings, vhosts } from "./db/schema";
import type { JobStep } from "./jobs";

const DISABLED_SETTING = "php_versions_disabled";
/** lsphp83 comes with the openlitespeed package: installed, but not offered until it is turned on here. */
const DEFAULT_DISABLED = ["83"];
/** Roundcube needs them on the webmail PHP version. */
const WEBMAIL_EXTENSIONS = ["intl", "sqlite3"];

export const phpLabel = (version: string) => `${version[0]}.${version.slice(1)}`;

/** Versions not offered when creating or changing an environment. */
export function disabledPhpVersions(db: Db): string[] {
  const row = db.select().from(settings).where(eq(settings.key, DISABLED_SETTING)).get();
  if (!row) return DEFAULT_DISABLED;
  const parsed = z.array(phpVersionSchema).safeParse(JSON.parse(row.value));
  return parsed.success ? parsed.data : DEFAULT_DISABLED;
}

function saveDisabled(db: Db, versions: string[]) {
  const value = JSON.stringify([...new Set(versions)].sort());
  db.insert(settings).values({ key: DISABLED_SETTING, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run();
}

/** Installed and turned on: what an environment can use. */
export async function offeredPhpVersions(db: Db, agent: AgentClient): Promise<string[]> {
  const disabled = new Set(disabledPhpVersions(db));
  return (await agent.call("php.versions", {})).versions.filter((version) => !disabled.has(version));
}

export interface PhpRouteDeps {
  db: Db;
  agent: AgentClient;
  readBody: <S extends z.ZodType>(c: Context, schema: S) => Promise<{ data: z.infer<S> } | { error: string }>;
  startJob: (c: Context, type: string, title: string, steps: JobStep[], detail: string) => Response | Promise<Response>;
}

/** Settings › PHP: versions of the server and their extensions. */
export function registerPhpRoutes(routes: Hono, { db, agent, readBody, startJob }: PhpRouteDeps) {
  const environmentsUsing = (version: string) =>
    db.select({ id: vhosts.id }).from(vhosts).where(eq(vhosts.phpVersion, version)).all().length;

  const webmailOn = async () => {
    const mail = await agent.call("mail.status", {}).catch(() => null);
    return Boolean(mail?.installed && mail.webmail);
  };

  const versionOf = (c: Context) => {
    const parsed = phpVersionSchema.safeParse(c.req.param("version"));
    return parsed.success ? parsed.data : null;
  };

  routes.get("/settings/php", async (c) => {
    const [status, webmail] = await Promise.all([agent.call("php.status", {}), webmailOn()]);
    const disabled = new Set(disabledPhpVersions(db));
    return c.json({
      versions: status.versions.map((state) => ({
        ...state,
        enabled: state.installed && !disabled.has(state.version),
        environments: environmentsUsing(state.version),
        webmail: webmail && state.version === WEBMAIL_PHP_VERSION,
      })),
    } satisfies PhpVersionsDto);
  });

  // Offered or not to environments. Those that already use it keep it.
  routes.post("/settings/php/:version/enabled", async (c) => {
    const version = versionOf(c);
    if (!version) return c.json({ error: "Invalid PHP version" }, 400);
    const body = await readBody(c, z.object({ enabled: z.boolean() }).strict());
    if ("error" in body) return c.json({ error: body.error }, 400);
    const installed = (await agent.call("php.versions", {})).versions;
    if (!installed.includes(version)) return c.json({ error: "That PHP version is not installed" }, 400);
    const disabled = disabledPhpVersions(db).filter((item) => item !== version);
    if (!body.data.enabled) {
      if (installed.every((item) => item === version || disabled.includes(item))) return c.json({ error: "At least one PHP version must stay on" }, 409);
      disabled.push(version);
    }
    saveDisabled(db, disabled);
    return c.json({ ok: true });
  });

  routes.post("/settings/php/:version/install", async (c) => {
    const version = versionOf(c);
    if (!version) return c.json({ error: "Invalid PHP version" }, 400);
    const status = await agent.call("php.status", {});
    const state = status.versions.find((item) => item.version === version);
    if (!state?.available) return c.json({ error: "The repository does not offer that PHP version" }, 400);
    if (state.installed) return c.json({ error: "That PHP version is already installed" }, 409);
    return startJob(c, "php.install", `Install PHP ${phpLabel(version)}`, [{
      name: "Install the packages",
      run: async () => {
        await agent.call("php.install", { version });
      },
    }], `lsphp${version}`);
  });

  routes.post("/settings/php/:version/reinstall", async (c) => {
    const version = versionOf(c);
    if (!version) return c.json({ error: "Invalid PHP version" }, 400);
    if (!(await agent.call("php.versions", {})).versions.includes(version)) return c.json({ error: "That PHP version is not installed" }, 400);
    return startJob(c, "php.reinstall", `Reinstall PHP ${phpLabel(version)}`, [{
      name: "Reinstall the packages and restart PHP",
      run: async () => {
        await agent.call("php.reinstall", { version });
      },
    }], `lsphp${version}`);
  });

  routes.post("/settings/php/:version/uninstall", async (c) => {
    const version = versionOf(c);
    if (!version) return c.json({ error: "Invalid PHP version" }, 400);
    if (!(await agent.call("php.versions", {})).versions.includes(version)) return c.json({ error: "That PHP version is not installed" }, 400);
    if (version === WEBMAIL_PHP_VERSION && (await webmailOn())) return c.json({ error: "The webmail runs on this PHP version" }, 409);
    const count = environmentsUsing(version);
    if (count > 0) return c.json({ error: `${count} environments use PHP ${phpLabel(version)}: change them first` }, 409);
    return startJob(c, "php.uninstall", `Uninstall PHP ${phpLabel(version)}`, [{
      name: "Remove the packages",
      run: async () => {
        await agent.call("php.uninstall", { version });
      },
    }], `lsphp${version}`);
  });

  routes.get("/settings/php/:version/extensions", async (c) => {
    const version = versionOf(c);
    if (!version) return c.json({ error: "Invalid PHP version" }, 400);
    try {
      return c.json((await agent.call("php.extensions", { version })) satisfies PhpExtensionsDto);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  routes.post("/settings/php/:version/extensions/:name", async (c) => {
    const version = versionOf(c);
    const name = phpExtensionSchema.safeParse(c.req.param("name"));
    if (!version || !name.success) return c.json({ error: "Invalid extension" }, 400);
    const body = await readBody(c, z.object({ state: z.enum(["enabled", "disabled", "absent"]) }).strict());
    if ("error" in body) return c.json({ error: body.error }, 400);
    const { state } = body.data;
    if (state !== "enabled" && version === WEBMAIL_PHP_VERSION && WEBMAIL_EXTENSIONS.includes(name.data) && (await webmailOn())) {
      return c.json({ error: "The webmail needs this extension" }, 409);
    }
    const label = phpLabel(version);
    const title = state === "enabled" ? `Turn on ${name.data} in PHP ${label}` : state === "disabled" ? `Turn off ${name.data} in PHP ${label}` : `Uninstall ${name.data} from PHP ${label}`;
    return startJob(c, "php.extension", title, [{
      name: "Apply the change and restart PHP",
      run: async () => {
        await agent.call("php.extension.set", { version, name: name.data, state });
      },
    }], `lsphp${version}-${name.data}: ${state}`);
  });
}
