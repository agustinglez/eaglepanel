import { z } from "zod";
import { phpVersionSchema } from "./validators";

/**
 * PHP versions and extensions of the server, as LiteSpeed packages them: `lsphp85` is PHP 8.5, and each extension is
 * a package `lsphp85-<name>` (`lsphp85-curl`, `lsphp85-imagick`). An installed extension has one or more `.ini` files
 * in `mods-available`, the directory lsphp scans: turning it off comments their `extension=` lines (ucf keeps the
 * change across updates), uninstalling removes the package.
 */

/** What follows `lsphp85-` in an extension package: `curl`, `imagick`, `mysql`. */
export const phpExtensionSchema = z.string().regex(/^[a-z0-9][a-z0-9.+-]{0,40}$/, "Invalid extension");

/** Not extensions: the base package (always there), headers and debug symbols. */
export const PHP_NON_EXTENSIONS = ["common", "dev", "dbg", "modules-source"] as const;

/**
 * Installed with a new version, when the repository has them. OPcache is separate only up to PHP 8.4 (built in
 * since 8.5). The rest is chosen afterwards in Settings.
 */
export const PHP_DEFAULT_EXTENSIONS = ["mysql", "curl", "intl", "opcache", "imagick", "redis", "memcached", "sqlite3"] as const;

const phpVersionStateSchema = z.object({
  version: phpVersionSchema,
  installed: z.boolean(),
  /** Installed version of the `lsphpXX` package; null if not installed. */
  packageVersion: z.string().nullable(),
  /** The LiteSpeed repository offers it for this distribution. */
  available: z.boolean(),
});

const phpExtensionStateSchema = z.object({
  name: phpExtensionSchema,
  description: z.string().nullable(),
  installed: z.boolean(),
  /** Modules (`.so`) it adds, with whether PHP loads them. Empty when it adds none (pear) or is not installed. */
  modules: z.array(z.object({ name: z.string(), enabled: z.boolean() })),
  /** Other extensions of the same version it needs (`redis` needs `igbinary`). */
  requires: z.array(phpExtensionSchema),
});

export const phpExtensionChangeSchema = z.object({ name: phpExtensionSchema, state: z.enum(["enabled", "disabled", "absent"]) }).strict();

/** Roundcube needs them on the webmail PHP version: they are not turned off there. */
export const PHP_WEBMAIL_EXTENSIONS = ["intl", "sqlite3"] as const;

export const phpOps = {
  /** Installed versions (`/usr/local/lsws/lsphpXX`), whether offered or not: the panel decides that. */
  "php.versions": {
    params: z.object({}).strict(),
    result: z.object({ versions: z.array(phpVersionSchema) }),
  },
  /** Every version installed or offered by the repository. */
  "php.status": {
    params: z.object({}).strict(),
    result: z.object({ versions: z.array(phpVersionStateSchema) }),
  },
  /** Every extension the repository offers for an installed version, and the modules compiled into PHP. */
  "php.extensions": {
    params: z.object({ version: phpVersionSchema }).strict(),
    result: z.object({ extensions: z.array(phpExtensionStateSchema), builtin: z.array(z.string()) }),
  },
  /** Installs `lsphpXX`, its base and the default extensions the repository has. */
  "php.install": {
    params: z.object({ version: phpVersionSchema }).strict(),
    result: z.object({ installed: z.array(z.string()) }),
  },
  /** Installs again every installed package of the version; extensions turned off stay off. */
  "php.reinstall": {
    params: z.object({ version: phpVersionSchema }).strict(),
    result: z.object({ reinstalled: z.array(z.string()) }),
  },
  /** Removes the version with all its extensions. Refuses if apt would also remove something else (openlitespeed). */
  "php.uninstall": {
    params: z.object({ version: phpVersionSchema }).strict(),
    result: z.object({ removed: z.array(z.string()) }),
  },
  /**
   * Several changes, applied together with one restart of PHP. `enabled`: installs it if needed, and turns on its
   * modules and those of what it requires. `disabled`: keeps it installed with its modules off. `absent`: uninstalls
   * it. Nothing is changed if one of them cannot be done.
   */
  "php.extensions.apply": {
    params: z.object({ version: phpVersionSchema, changes: z.array(phpExtensionChangeSchema).min(1).max(200) }).strict(),
    result: z.object({ installed: z.array(z.string()), removed: z.array(z.string()) }),
  },
} as const;

export type PhpExtensionState = z.infer<typeof phpExtensionStateSchema>;
export type PhpExtensionChange = z.infer<typeof phpExtensionChangeSchema>;

export interface PhpVersionDto {
  version: string;
  installed: boolean;
  packageVersion: string | null;
  available: boolean;
  /** Offered when creating or changing an environment. */
  enabled: boolean;
  /** Environments that use it. */
  environments: number;
  /** Runs the webmail (Roundcube): it cannot be turned off or removed. */
  webmail: boolean;
}

export interface PhpVersionsDto {
  versions: PhpVersionDto[];
}

export interface PhpExtensionsDto {
  extensions: PhpExtensionState[];
  builtin: string[];
}
