import {
  PHP_DEFAULT_EXTENSIONS,
  PHP_NON_EXTENSIONS,
  type AgentOpParams,
  type AgentOpResult,
  type PhpExtensionChange,
  type PhpExtensionState,
  type phpOps,
} from "@eaglepanel/shared";
import type { Host } from "./host";
import { olsSynced, withOlsLock } from "./htaccess-watcher";
import { LSWS } from "./ols";
import { APT_OPTIONS, installedPackages } from "./packages";

/** `85` → `/usr/local/lsws/lsphp85/etc/php/8.5/mods-available`: the directory lsphp scans for .ini files. */
export const modsDir = (version: string) => `${LSWS}/lsphp${version}/etc/php/${version[0]}.${version.slice(1)}/mods-available`;

const EXTENSION_LINE = /^(\s*)(;\s*)?((?:zend_)?extension\s*=\s*"?)([^"\s;]+)("?.*)$/;

/** `extension=mysqli.so`, `zend_extension=/path/opcache.so`, `extension = redis` → `mysqli`, `opcache`, `redis`. */
const moduleOf = (value: string) => value.split("/").pop()!.replace(/\.so$/, "");

/** Modules an .ini loads, and whether the line is active. A line commented out does not load it. */
export function iniModules(content: string): { name: string; enabled: boolean }[] {
  const result: { name: string; enabled: boolean }[] = [];
  for (const line of content.split("\n")) {
    const match = EXTENSION_LINE.exec(line);
    if (match) result.push({ name: moduleOf(match[4]!), enabled: match[2] === undefined });
  }
  return result;
}

/** Comments or uncomments the lines of `module`. The rest of the file stays as it was. */
export function setIniModule(content: string, module: string, enabled: boolean): string {
  return content
    .split("\n")
    .map((line) => {
      const match = EXTENSION_LINE.exec(line);
      if (!match || moduleOf(match[4]!) !== module) return line;
      return `${match[1]}${enabled ? "" : ";"}${match[3]}${match[4]}${match[5]}`;
    })
    .join("\n");
}

/** Modules a package adds: its `.so` files, from `dpkg -L`. */
export function packageModules(fileList: string): string[] {
  return [...new Set(fileList.split("\n").map((line) => /\/lib\/php\/\d+\/([^/]+)\.so$/.exec(line.trim())?.[1]).filter((name): name is string => name !== undefined))];
}

/** `php -n -m`: without any .ini, only what is compiled into PHP is listed. */
export function builtinModules(output: string): string[] {
  const modules: string[] = [];
  let section = "";
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) section = line;
    else if (line && section === "[PHP Modules]") modules.push(line);
  }
  return modules;
}

/** `apt-cache show --no-all-versions a b`: the first description line of each package. */
export function packageDescriptions(output: string): Map<string, string> {
  const result = new Map<string, string>();
  let current: string | null = null;
  for (const line of output.split("\n")) {
    const pkg = /^Package:\s*(\S+)/.exec(line);
    if (pkg) current = pkg[1]!;
    const description = /^Description(?:-[a-zA-Z_]+)?:\s*(.+)$/.exec(line);
    if (current && description && !result.has(current)) result.set(current, description[1]!.trim());
  }
  return result;
}

/** `apt-cache depends a b`: what each package depends on, only among `prefix*` packages. */
export function packageDepends(output: string, prefix: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of output.split("\n")) {
    if (/^\S/.test(line)) {
      current = line.trim();
      result.set(current, []);
      continue;
    }
    const dep = /^\s+\|?(?:Pre)?Depends:\s*<?([^\s>]+)>?/.exec(line);
    if (current && dep && dep[1]!.startsWith(prefix)) result.get(current)!.push(dep[1]!);
  }
  return result;
}

/** `apt-get -s purge`: every package it would remove ("Purg name [version]"; "Remv" with remove). */
export function simulatedRemovals(output: string): string[] {
  return output.split("\n").map((line) => /^(?:Purg|Remv) (\S+)/.exec(line)?.[1]).filter((name): name is string => name !== undefined);
}

type ExtensionTarget = PhpExtensionChange["state"];

export interface ExtensionPlan {
  /** Not installed: installed, with their modules on. */
  install: string[];
  /** Installed with their modules off: they come on. */
  enable: string[];
  disable: string[];
  remove: string[];
}

const currentState = (extension: PhpExtensionState): ExtensionTarget =>
  !extension.installed ? "absent" : extension.modules.length === 0 || extension.modules.some((module) => module.enabled) ? "enabled" : "disabled";

/**
 * What a set of changes does to the extensions of a version, by name. What an extension turned on requires comes on
 * too; turning off or removing what one left on requires is refused, naming it. Throws before anything changes.
 */
export function planExtensions(list: PhpExtensionState[], changes: PhpExtensionChange[]): ExtensionPlan {
  const byName = new Map(list.map((extension) => [extension.name, extension]));
  const wanted = new Map<string, ExtensionTarget>();
  for (const { name, state } of changes) {
    const extension = byName.get(name);
    if (!extension) throw new Error(`The repository has no ${name} extension for this version`);
    if (state === "disabled" && !extension.installed) throw new Error(`${name} is not installed`);
    if (state === "disabled" && extension.modules.length === 0) throw new Error(`${name} adds no module to turn off: uninstall it`);
    wanted.set(name, state);
  }
  const final = new Map(list.map((extension) => [extension.name, wanted.get(extension.name) ?? currentState(extension)]));

  const pending = [...wanted].filter(([, state]) => state === "enabled").map(([name]) => name);
  while (pending.length > 0) {
    for (const dep of byName.get(pending.pop()!)?.requires ?? []) {
      if (byName.has(dep) && final.get(dep) !== "enabled" && !wanted.has(dep)) {
        final.set(dep, "enabled");
        pending.push(dep);
      }
    }
  }
  for (const [dep, state] of wanted) {
    if (state === "enabled") continue;
    const dependents = list.filter((extension) => final.get(extension.name) === "enabled" && extension.requires.includes(dep)).map((extension) => extension.name);
    if (dependents.length > 0) throw new Error(`${dependents.join(", ")} need ${dep}: turn them off first`);
  }

  const plan: ExtensionPlan = { install: [], enable: [], disable: [], remove: [] };
  for (const extension of list) {
    const after = final.get(extension.name)!;
    if (after === currentState(extension)) continue;
    if (after === "enabled") plan[extension.installed ? "enable" : "install"].push(extension.name);
    else if (after === "disabled") plan.disable.push(extension.name);
    else plan.remove.push(extension.name);
  }
  return plan;
}

const extensionOf = (version: string, pkg: string) => pkg.slice(`lsphp${version}-`.length);
const isExtension = (version: string, pkg: string) =>
  pkg.startsWith(`lsphp${version}-`) && !(PHP_NON_EXTENSIONS as readonly string[]).includes(extensionOf(version, pkg));

async function must(host: Host, command: string, args: string[]): Promise<string> {
  const { code, stdout, stderr } = await host.run(command, args);
  if (code !== 0) throw new Error(`${command} failed: ${(stderr || stdout).trim().split("\n").slice(-4).join(" ").slice(0, 400)}`);
  return stdout;
}

const apt = (host: Host, args: string[]) =>
  must(host, "env", [
    "DEBIAN_FRONTEND=noninteractive",
    // The .ini files in mods-available are ucf files: an extension turned off stays off.
    "UCF_FORCE_CONFFOLD=1",
    "apt-get",
    ...APT_OPTIONS,
    "-o", "Dpkg::Options::=--force-confdef",
    "-o", "Dpkg::Options::=--force-confold",
    ...args,
  ]);

/**
 * Installs with fresh package lists: with old ones apt asks for versions the mirror already replaced (404). If the
 * update fails, apt still tries with what it has.
 */
async function aptInstall(host: Host, args: string[]): Promise<void> {
  await host.run("env", ["DEBIAN_FRONTEND=noninteractive", "apt-get", ...APT_OPTIONS, "update"]);
  await apt(host, ["-y", "install", ...args]);
}

/** Packages the LiteSpeed repository offers starting with `prefix`. */
async function repositoryPackages(host: Host, prefix: string): Promise<string[]> {
  const { stdout } = await host.run("apt-cache", ["pkgnames", prefix]);
  return stdout.split("\n").map((line) => line.trim()).filter(Boolean).sort();
}

async function installedNames(host: Host): Promise<Set<string>> {
  return new Set((await installedPackages(host)).map((pkg) => pkg.name));
}

async function assertInstalled(host: Host, version: string): Promise<Set<string>> {
  const installed = await installedNames(host);
  if (!installed.has(`lsphp${version}`)) throw new Error(`PHP ${version[0]}.${version.slice(1)} is not installed`);
  return installed;
}

/** Graceful restart: lsphp processes start again and read the .ini files; open connections finish. */
async function restartPhp(host: Host): Promise<void> {
  await withOlsLock(async () => {
    await must(host, `${LSWS}/bin/lswsctrl`, ["restart"]);
    olsSynced(true);
  });
}

/** Every .ini in mods-available, by file name. */
async function readInis(host: Host, version: string): Promise<Map<string, string>> {
  const dir = modsDir(version);
  const { stdout } = await host.run("ls", ["-1", "--", dir]);
  const result = new Map<string, string>();
  for (const name of stdout.split("\n").map((line) => line.trim()).filter((line) => line.endsWith(".ini"))) {
    const content = await host.readFile(`${dir}/${name}`);
    if (content !== null) result.set(name, content);
  }
  return result;
}

async function modulesOf(host: Host, pkg: string): Promise<string[]> {
  const { code, stdout } = await host.run("dpkg", ["-L", pkg]);
  return code === 0 ? packageModules(stdout) : [];
}

/** Turns modules on or off in every .ini that loads them. */
async function setModules(host: Host, version: string, modules: string[], enabled: boolean): Promise<void> {
  if (modules.length === 0) return;
  for (const [name, content] of await readInis(host, version)) {
    let next = content;
    for (const module of modules) next = setIniModule(next, module, enabled);
    if (next !== content) await host.writeFileAtomic(`${modsDir(version)}/${name}`, next, 0o644);
  }
}

async function extensions(host: Host, version: string): Promise<{ extensions: PhpExtensionState[]; builtin: string[] }> {
  const installed = await assertInstalled(host, version);
  const prefix = `lsphp${version}-`;
  const names = [...new Set([...(await repositoryPackages(host, prefix)), ...[...installed].filter((name) => name.startsWith(prefix))])]
    .filter((name) => isExtension(version, name))
    .sort();
  if (names.length === 0) return { extensions: [], builtin: [] };

  const [show, depends, inis, php] = await Promise.all([
    host.run("apt-cache", ["show", "--no-all-versions", ...names]),
    host.run("apt-cache", ["depends", ...names]),
    readInis(host, version),
    host.run(`${LSWS}/lsphp${version}/bin/php`, ["-n", "-m"]),
  ]);
  const descriptions = packageDescriptions(show.stdout);
  const requires = packageDepends(depends.stdout, prefix);
  const states = new Map<string, boolean>();
  for (const content of inis.values()) {
    for (const { name, enabled } of iniModules(content)) states.set(name, (states.get(name) ?? false) || enabled);
  }

  const list = await Promise.all(
    names.map(async (pkg) => {
      const isInstalled = installed.has(pkg);
      const modules = isInstalled ? await modulesOf(host, pkg) : [];
      return {
        name: extensionOf(version, pkg),
        description: descriptions.get(pkg) ?? null,
        installed: isInstalled,
        // A module without its .ini is not loaded either.
        modules: modules.map((name) => ({ name, enabled: states.get(name) ?? false })),
        requires: (requires.get(pkg) ?? []).filter((dep) => isExtension(version, dep)).map((dep) => extensionOf(version, dep)),
      };
    }),
  );
  return { extensions: list, builtin: builtinModules(php.stdout) };
}

async function install(host: Host, version: string): Promise<string[]> {
  const offered = new Set(await repositoryPackages(host, `lsphp${version}`));
  if (!offered.has(`lsphp${version}`)) throw new Error(`The LiteSpeed repository does not offer PHP ${version[0]}.${version.slice(1)} for this server`);
  const packages = [`lsphp${version}`, `lsphp${version}-common`, ...PHP_DEFAULT_EXTENSIONS.map((name) => `lsphp${version}-${name}`)].filter((pkg) => offered.has(pkg));
  await aptInstall(host, packages);
  return packages;
}

async function reinstall(host: Host, version: string): Promise<string[]> {
  const installed = await assertInstalled(host, version);
  const packages = [...installed].filter((name) => name === `lsphp${version}` || name.startsWith(`lsphp${version}-`)).sort();
  await aptInstall(host, ["--reinstall", ...packages]);
  await restartPhp(host);
  return packages;
}

/**
 * What apt would remove with `packages`. Throws if that includes anything outside `allowed`. They are purged: with
 * `remove` their .ini files stay in mods-available, and PHP keeps trying to load a module that is gone.
 */
async function checkRemoval(host: Host, packages: string[], allowed: (name: string) => boolean): Promise<string[]> {
  const removals = simulatedRemovals(await apt(host, ["-s", "purge", ...packages]));
  const others = removals.filter((name) => !allowed(name));
  if (others.length > 0) throw new Error(`Uninstalling it would also remove ${others.join(", ")}`);
  return removals;
}

async function remove(host: Host, packages: string[], allowed: (name: string) => boolean): Promise<string[]> {
  const removals = await checkRemoval(host, packages, allowed);
  await apt(host, ["-y", "purge", ...packages]);
  return removals;
}

async function uninstall(host: Host, version: string): Promise<string[]> {
  const installed = await assertInstalled(host, version);
  const family = (name: string) => name === `lsphp${version}` || name.startsWith(`lsphp${version}-`);
  return remove(host, [...installed].filter(family).sort(), family);
}

async function applyExtensions(host: Host, { version, changes }: AgentOpParams<"php.extensions.apply">): Promise<AgentOpResult<"php.extensions.apply">> {
  for (const { name } of changes) {
    if (!isExtension(version, `lsphp${version}-${name}`)) throw new Error(`${name} is not an extension`);
  }
  const { extensions: list } = await extensions(host, version);
  const plan = planExtensions(list, changes);
  const pkg = (name: string) => `lsphp${version}-${name}`;
  const removing = plan.remove.map(pkg);
  // Checked first, so nothing changes if it is refused: removing igbinary would take redis.
  const removed = removing.length > 0 ? await checkRemoval(host, removing, (name) => removing.includes(name)) : [];

  if (plan.install.length > 0) await aptInstall(host, plan.install.map(pkg));
  if (removing.length > 0) await apt(host, ["-y", "purge", ...removing]);
  // Also what was just installed: an .ini left commented out by an earlier removal would stay so.
  const on = (await Promise.all([...plan.install, ...plan.enable].map((name) => modulesOf(host, pkg(name))))).flat();
  await setModules(host, version, on, true);
  const off = plan.disable.flatMap((name) => list.find((extension) => extension.name === name)!.modules.map((module) => module.name));
  await setModules(host, version, off, false);
  await restartPhp(host);
  return { installed: plan.install.map(pkg), removed };
}

/** Development: a server with PHP 8.5 and 8.4 installed, so the screen can be tried without one. */
const sandbox = {
  versions: new Map<string, string | null>([["86", null], ["85", "8.5.1-1+noble"], ["84", "8.4.16-1+noble"], ["83", "8.3.29-1+noble"], ["82", null]]),
  extensions: new Map<string, Map<string, { installed: boolean; enabled: boolean }>>(),
};
const SANDBOX_EXTENSIONS: Record<string, string> = {
  apcu: "APC User Cache for PHP",
  curl: "CURL module for PHP",
  igbinary: "igbinary module for PHP",
  imagick: "Provides a wrapper to the ImageMagick library",
  imap: "IMAP module for PHP",
  intl: "Internationalisation module for PHP",
  ioncube: "ionCube Loader for PHP",
  ldap: "LDAP module for PHP",
  mailparse: "Email message manipulation for PHP",
  memcached: "memcached extension module for PHP",
  msgpack: "MessagePack serializer for PHP",
  mysql: "MySQL module for PHP",
  opcache: "Zend OpCache module for PHP",
  pear: "PEAR - PHP Extension and Application Repository",
  pgsql: "PostgreSQL module for PHP",
  pspell: "pspell module for PHP",
  redis: "PHP extension for interfacing with Redis",
  snmp: "SNMP module for PHP",
  sqlite3: "SQLite3 module for PHP",
  sybase: "Sybase module for PHP",
  tidy: "tidy module for PHP",
};
const SANDBOX_REQUIRES: Record<string, string[]> = { redis: ["igbinary"], memcached: ["igbinary", "msgpack"] };
const SANDBOX_MODULES: Record<string, string[]> = { mysql: ["mysqli", "pdo_mysql"], sqlite3: ["sqlite3", "pdo_sqlite"], sybase: ["pdo_dblib"], pear: [] };

function sandboxExtensions(version: string) {
  let state = sandbox.extensions.get(version);
  if (!state) {
    state = new Map(Object.keys(SANDBOX_EXTENSIONS).map((name) => [name, { installed: ["mysql", "redis", "igbinary", "msgpack", "memcached", "intl", "sqlite3"].includes(name), enabled: true }]));
    sandbox.extensions.set(version, state);
  }
  return state;
}

function sandboxList(version: string): { extensions: PhpExtensionState[]; builtin: string[] } {
  if (!sandbox.versions.get(version)) throw new Error(`PHP ${version[0]}.${version.slice(1)} is not installed`);
  const all = sandboxExtensions(version);
  return {
    extensions: Object.entries(SANDBOX_EXTENSIONS)
      .filter(([name]) => !(version >= "85" && name === "opcache"))
      .map(([name, description]) => {
        const state = all.get(name)!;
        return {
          name,
          description,
          installed: state.installed,
          modules: state.installed ? (SANDBOX_MODULES[name] ?? [name]).map((module) => ({ name: module, enabled: state.enabled })) : [],
          requires: SANDBOX_REQUIRES[name] ?? [],
        };
      }),
    builtin: ["bcmath", "bz2", "calendar", "Core", "ctype", "date", "dom", "exif", "fileinfo", "filter", "ftp", "gd", "gettext", "gmp", "hash", "iconv", "json", "libxml", "mbstring", "mysqlnd", "openssl", "pcntl", "pcre", "PDO", "Phar", "posix", "random", "readline", "Reflection", "session", "SimpleXML", "soap", "sockets", "sodium", "SPL", "standard", "tokenizer", "xml", "xmlreader", "xmlwriter", "xsl", "zip", "zlib"],
  };
}

function sandboxApply({ version, changes }: AgentOpParams<"php.extensions.apply">): AgentOpResult<"php.extensions.apply"> {
  const { extensions: list } = sandboxList(version);
  const plan = planExtensions(list, changes);
  const all = sandboxExtensions(version);
  // apt would take what depends on a removed package.
  const taken = list.filter((extension) => extension.installed && !plan.remove.includes(extension.name) && extension.requires.some((dep) => plan.remove.includes(dep)));
  if (taken.length > 0) throw new Error(`Uninstalling it would also remove ${taken.map((extension) => `lsphp${version}-${extension.name}`).join(", ")}`);
  for (const name of [...plan.install, ...plan.enable]) all.set(name, { installed: true, enabled: true });
  for (const name of plan.disable) all.set(name, { installed: true, enabled: false });
  for (const name of plan.remove) all.set(name, { installed: false, enabled: true });
  return { installed: plan.install.map((name) => `lsphp${version}-${name}`), removed: plan.remove.map((name) => `lsphp${version}-${name}`) };
}

type PhpHandlers = {
  [N in keyof typeof phpOps]: (params: AgentOpParams<N>, host: Host) => Promise<AgentOpResult<N>>;
};

export const phpHandlers: PhpHandlers = {
  "php.versions": async (_params, host) => {
    if (host.sandbox) return { versions: [...sandbox.versions].filter(([, installed]) => installed).map(([version]) => version) };
    const versions = [...(await installedNames(host))]
      .map((name) => /^lsphp(\d{2})$/.exec(name)?.[1])
      .filter((version): version is string => version !== undefined);
    return { versions: versions.sort().reverse() };
  },

  "php.status": async (_params, host) => {
    if (host.sandbox) {
      return { versions: [...sandbox.versions].map(([version, packageVersion]) => ({ version, installed: packageVersion !== null, packageVersion, available: true })) };
    }
    const [installed, offered] = await Promise.all([installedPackages(host), repositoryPackages(host, "lsphp")]);
    const versions = new Map<string, { packageVersion: string | null; available: boolean }>();
    for (const name of offered) {
      const version = /^lsphp(\d{2})$/.exec(name)?.[1];
      if (version) versions.set(version, { packageVersion: null, available: true });
    }
    for (const pkg of installed) {
      const version = /^lsphp(\d{2})$/.exec(pkg.name)?.[1];
      if (version) versions.set(version, { packageVersion: pkg.version, available: versions.has(version) });
    }
    return {
      versions: [...versions]
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([version, { packageVersion, available }]) => ({ version, installed: packageVersion !== null, packageVersion, available })),
    };
  },

  "php.extensions": async ({ version }, host) => (host.sandbox ? sandboxList(version) : extensions(host, version)),

  "php.install": async ({ version }, host) => {
    if (host.sandbox) {
      sandbox.versions.set(version, `${version[0]}.${version.slice(1)}.0-1+noble`);
      return { installed: [`lsphp${version}`, `lsphp${version}-common`] };
    }
    return { installed: await install(host, version) };
  },

  "php.reinstall": async ({ version }, host) => {
    if (host.sandbox) return { reinstalled: [`lsphp${version}`, `lsphp${version}-common`] };
    return { reinstalled: await reinstall(host, version) };
  },

  "php.uninstall": async ({ version }, host) => {
    if (host.sandbox) {
      // lsphp83 is a dependency of the openlitespeed package.
      if (version === "83") throw new Error("Uninstalling it would also remove openlitespeed");
      sandbox.versions.set(version, null);
      sandbox.extensions.delete(version);
      return { removed: [`lsphp${version}`] };
    }
    return { removed: await uninstall(host, version) };
  },

  "php.extensions.apply": async (params, host) => (host.sandbox ? sandboxApply(params) : applyExtensions(host, params)),
};
