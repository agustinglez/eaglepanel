import { describe, expect, test } from "bun:test";
import { builtinModules, iniModules, modsDir, packageDepends, packageDescriptions, packageModules, planExtensions, setIniModule, simulatedRemovals } from "./php";

const MYSQL_INI = "; configuration for php mysql module\n; priority=20\nextension=mysqli.so\n";

describe("PHP extensions", () => {
  test("mods-available of each version", () => {
    expect(modsDir("85")).toBe("/usr/local/lsws/lsphp85/etc/php/8.5/mods-available");
    expect(modsDir("74")).toBe("/usr/local/lsws/lsphp74/etc/php/7.4/mods-available");
  });

  test("an .ini: the modules it loads, ignoring comments that are not extension lines", () => {
    expect(iniModules(MYSQL_INI)).toEqual([{ name: "mysqli", enabled: true }]);
    expect(iniModules(";extension=redis.so\nzend_extension=/usr/local/lsws/lsphp84/lib/php/20240924/opcache.so\nextension = \"igbinary\"\n")).toEqual([
      { name: "redis", enabled: false },
      { name: "opcache", enabled: true },
      { name: "igbinary", enabled: true },
    ]);
  });

  test("turning a module off and on again leaves the file as it was", () => {
    const off = setIniModule(MYSQL_INI, "mysqli", false);
    expect(off).toBe("; configuration for php mysql module\n; priority=20\n;extension=mysqli.so\n");
    expect(iniModules(off)).toEqual([{ name: "mysqli", enabled: false }]);
    expect(setIniModule(off, "mysqli", true)).toBe(MYSQL_INI);
    // Another module's lines are not touched.
    expect(setIniModule(MYSQL_INI, "pdo_mysql", false)).toBe(MYSQL_INI);
  });

  test("modules of a package, from dpkg -L", () => {
    const list = "/.\n/usr/local/lsws/lsphp85/lib/php/20250925\n/usr/local/lsws/lsphp85/lib/php/20250925/mysqli.so\n/usr/local/lsws/lsphp85/lib/php/20250925/pdo_mysql.so\n/usr/local/lsws/lsphp85/share/lsphp85-mysql/mysql/mysqli.ini\n";
    expect(packageModules(list)).toEqual(["mysqli", "pdo_mysql"]);
    expect(packageModules("/usr/local/lsws/lsphp85/share/php/PEAR.php\n")).toEqual([]);
  });

  test("php -n -m: only the PHP modules section", () => {
    expect(builtinModules("[PHP Modules]\nbcmath\nCore\nzip\n\n[Zend Modules]\nZend OPcache\n")).toEqual(["bcmath", "Core", "zip"]);
  });

  test("apt-cache show and depends", () => {
    expect(packageDescriptions("Package: lsphp85-imagick\nVersion: 3.8\nDescription: Provides a wrapper to the ImageMagick library\nDescription-md5: x\n\nPackage: lsphp85-tidy\nDescription-en: tidy module for PHP\n")).toEqual(
      new Map([
        ["lsphp85-imagick", "Provides a wrapper to the ImageMagick library"],
        ["lsphp85-tidy", "tidy module for PHP"],
      ]),
    );
    const depends = packageDepends("lsphp85-redis\n  Depends: lsphp85-igbinary\n  Depends: lsphp85-common\n  Depends: libc6\n  Suggests: redis-server\nlsphp85-imagick\n  Depends: libgomp1\n", "lsphp85-");
    expect(depends.get("lsphp85-redis")).toEqual(["lsphp85-igbinary", "lsphp85-common"]);
    expect(depends.get("lsphp85-imagick")).toEqual([]);
  });

  test("apt-get -s purge or remove: every package it would take", () => {
    expect(simulatedRemovals("Reading package lists...\nRemv lsphp83-common [8.3.29-1]\nRemv openlitespeed [1.8.4-1]\nRemv lsphp83 [8.3.29-1]\n")).toEqual(["lsphp83-common", "openlitespeed", "lsphp83"]);
    expect(simulatedRemovals("Purg lsphp85-redis [8.5.0]\nPurg lsphp85-igbinary [3.2.16]\n")).toEqual(["lsphp85-redis", "lsphp85-igbinary"]);
  });
});

describe("PHP extension changes", () => {
  const ext = (name: string, state: "on" | "off" | "absent", requires: string[] = []) => ({
    name,
    description: null,
    installed: state !== "absent",
    modules: state === "absent" ? [] : [{ name, enabled: state === "on" }],
    requires,
  });
  const list = [ext("igbinary", "on"), ext("msgpack", "off"), ext("redis", "on", ["igbinary"]), ext("memcached", "absent", ["igbinary", "msgpack"]), ext("curl", "absent"), ext("mysql", "off")];

  test("several changes at once; what an extension turned on requires comes on too", () => {
    expect(planExtensions(list, [{ name: "memcached", state: "enabled" }, { name: "curl", state: "enabled" }, { name: "redis", state: "disabled" }])).toEqual({
      install: ["memcached", "curl"],
      enable: ["msgpack"],
      disable: ["redis"],
      remove: [],
    });
  });

  test("what is still needed is not turned off, unless what needs it goes too", () => {
    expect(() => planExtensions(list, [{ name: "igbinary", state: "disabled" }])).toThrow("redis need igbinary: turn them off first");
    expect(() => planExtensions(list, [{ name: "memcached", state: "enabled" }, { name: "msgpack", state: "absent" }])).toThrow("memcached need msgpack");
    expect(planExtensions(list, [{ name: "redis", state: "absent" }, { name: "igbinary", state: "disabled" }])).toEqual({ install: [], enable: [], disable: ["igbinary"], remove: ["redis"] });
  });

  test("a change to the state it already has does nothing; unknown or not installed is refused", () => {
    expect(planExtensions(list, [{ name: "redis", state: "enabled" }])).toEqual({ install: [], enable: [], disable: [], remove: [] });
    expect(() => planExtensions(list, [{ name: "nope", state: "enabled" }])).toThrow("no nope extension");
    expect(() => planExtensions(list, [{ name: "curl", state: "disabled" }])).toThrow("curl is not installed");
  });
});
