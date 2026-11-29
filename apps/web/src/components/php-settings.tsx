import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  PHP_WEBMAIL_EXTENSIONS,
  type JobCreatedDto,
  type PhpExtensionChange,
  type PhpExtensionState,
  type PhpExtensionsDto,
  type PhpVersionDto,
  type PhpVersionsDto,
} from "@eaglepanel/shared";
import { EllipsisVerticalIcon } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActionFeedback, useJobAction } from "@/components/job-action";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";

const label = (version: string) => `PHP ${version[0]}.${version.slice(1)}`;

type ExtensionState = PhpExtensionChange["state"];
type VersionAction = "install" | "reinstall" | "uninstall";
type VersionJob = { version: string; action: VersionAction } | { version: string; changes: PhpExtensionChange[] };

const currentState = (extension: PhpExtensionState): ExtensionState =>
  !extension.installed ? "absent" : extension.modules.length === 0 || extension.modules.some((module) => module.enabled) ? "enabled" : "disabled";

/** Extensions to choose, applied together on Save. */
function ExtensionsDialog({ version, onClose, onSave }: { version: PhpVersionDto; onClose: () => void; onSave: (changes: PhpExtensionChange[]) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Map<string, ExtensionState>>(new Map());
  const [filter, setFilter] = useState("");
  const extensions = useQuery({
    queryKey: ["php", "extensions", version.version],
    queryFn: () => api.get<PhpExtensionsDto>(`/settings/php/${version.version}/extensions`),
  });
  const list = extensions.data?.extensions ?? [];
  const byName = new Map(list.map((extension) => [extension.name, extension]));
  const stateOf = (extension: PhpExtensionState) => draft.get(extension.name) ?? currentState(extension);
  const webmailNeeds = (name: string) => version.webmail && (PHP_WEBMAIL_EXTENSIONS as readonly string[]).includes(name);

  const change = (name: string, state: ExtensionState) =>
    setDraft((previous) => {
      const next = new Map(previous);
      const set = (current: string, value: ExtensionState) => {
        const extension = byName.get(current);
        if (!extension) return;
        if (value === currentState(extension)) next.delete(current);
        else next.set(current, value);
      };
      set(name, state);
      // What it requires comes on with it.
      const pending = state === "enabled" ? [name] : [];
      while (pending.length > 0) {
        for (const dep of byName.get(pending.pop()!)?.requires ?? []) {
          const extension = byName.get(dep);
          if (extension && (next.get(dep) ?? currentState(extension)) !== "enabled") {
            set(dep, "enabled");
            pending.push(dep);
          }
        }
      }
      return next;
    });

  const query = filter.trim().toLowerCase();
  const shown = list.filter((extension) => !query || extension.name.includes(query) || extension.description?.toLowerCase().includes(query));
  const pendingLabel: Record<ExtensionState, string> = { enabled: t("Will be turned on"), disabled: t("Will be turned off"), absent: t("Will be uninstalled") };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("Extensions of {{name}}", { name: label(version.version) })}</DialogTitle>
          <DialogDescription>
            {t("Every extension the LiteSpeed repository has for this version. Turning one on installs it if needed; turning it off keeps it installed but PHP does not load it. Changes are applied on Save, with one restart of PHP: sites are briefly interrupted.")}
          </DialogDescription>
        </DialogHeader>
        <Input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t("Filter")} aria-label={t("Filter")} />
        <div className="-mx-4 min-h-0 flex-1 overflow-y-auto border-y px-4">
          {extensions.isPending && <Skeleton className="my-3 h-60 w-full" />}
          {extensions.isError && <Alert variant="destructive" className="my-3"><AlertDescription>{extensions.error.message}</AlertDescription></Alert>}
          <ul className="divide-y">
            {shown.map((extension) => {
              const state = stateOf(extension);
              const pending = draft.get(extension.name);
              const neededBy = list.filter((other) => stateOf(other) === "enabled" && other.requires.includes(extension.name)).map((other) => other.name);
              const keptBy = list.filter((other) => stateOf(other) !== "absent" && other.requires.includes(extension.name)).map((other) => other.name);
              const locked = webmailNeeds(extension.name)
                ? t("The webmail needs this extension")
                : neededBy.length > 0
                  ? t("Needed by {{list}}", { list: neededBy.join(", ") })
                  : null;
              const status = pending ? pendingLabel[pending] : !extension.installed ? t("Not installed") : state === "enabled" ? t("On") : t("Off");
              return (
                <li key={extension.name} className="flex items-center gap-3 py-2.5">
                  <span title={state === "enabled" ? (locked ?? undefined) : undefined}>
                    <Switch
                      checked={state === "enabled"}
                      disabled={state === "enabled" && locked !== null}
                      aria-label={t("Turn on {{name}}", { name: extension.name })}
                      // Without modules (pear) there is nothing to turn off: off means uninstalled.
                      onCheckedChange={(on) => change(extension.name, on ? "enabled" : extension.installed && extension.modules.length > 0 ? "disabled" : "absent")}
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{extension.name}</div>
                    {extension.description && <div className="truncate text-xs text-muted-foreground" title={extension.description}>{extension.description}</div>}
                    {extension.requires.length > 0 && <div className="text-xs text-muted-foreground">{t("Requires: {{list}}", { list: extension.requires.join(", ") })}</div>}
                  </div>
                  <Badge variant={pending ? "secondary" : state === "enabled" ? "default" : "outline"} className="shrink-0">{status}</Badge>
                  {extension.installed && (
                    state === "absent" ? (
                      <Button variant="ghost" size="sm" className="shrink-0" onClick={() => change(extension.name, "disabled" === currentState(extension) ? "disabled" : "enabled")}>
                        {t("Undo")}
                      </Button>
                    ) : (
                      <span title={keptBy.length > 0 ? t("Needed by {{list}}", { list: keptBy.join(", ") }) : undefined}>
                        <Button variant="ghost" size="sm" className="shrink-0" disabled={keptBy.length > 0 || webmailNeeds(extension.name)} onClick={() => change(extension.name, "absent")}>
                          {t("Uninstall")}
                        </Button>
                      </span>
                    )
                  )}
                </li>
              );
            })}
          </ul>
          {extensions.data && shown.length === 0 && <p className="py-6 text-center text-muted-foreground">{t("No results.")}</p>}
          {extensions.data && extensions.data.builtin.length > 0 && !query && (
            <div className="flex flex-col gap-2 border-t py-3">
              <p className="text-xs text-muted-foreground">{t("Built into PHP: always loaded, they cannot be turned off.")}</p>
              <div className="flex flex-wrap gap-1">
                {extensions.data.builtin.map((name) => <Badge key={name} variant="outline" className="font-mono">{name}</Badge>)}
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("Cancel")}</Button>
          <Button disabled={draft.size === 0} onClick={() => onSave([...draft].map(([name, state]) => ({ name, state })))}>
            {draft.size > 0 ? t("Save ({{count}})", { count: draft.size }) : t("Save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function VersionActions({ version, busy, onAction, onExtensions }: { version: PhpVersionDto; busy: boolean; onAction: (action: VersionAction) => void; onExtensions: () => void }) {
  const { t } = useTranslation();
  if (!version.installed) {
    return version.available ? <Button variant="outline" size="sm" disabled={busy} onClick={() => onAction("install")}>{t("Install")}</Button> : null;
  }
  const blocked = version.webmail
    ? t("The webmail runs on this PHP version")
    : version.environments > 0
      ? t("Used by {{count}} environments: change them first", { count: version.environments })
      : null;
  return (
    <div className="flex items-center justify-end gap-1">
      <Button variant="outline" size="sm" disabled={busy} onClick={onExtensions}>{t("Extensions")}</Button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" disabled={busy} aria-label={t("Actions for {{name}}", { name: label(version.version) })} />}>
          <EllipsisVerticalIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-40">
          <DropdownMenuItem onClick={() => onAction("reinstall")}>{t("Reinstall")}</DropdownMenuItem>
          <DropdownMenuItem variant="destructive" disabled={blocked !== null} title={blocked ?? undefined} onClick={() => onAction("uninstall")}>
            {t("Uninstall")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** Settings › PHP: versions of the server, which ones environments can use, and their extensions. */
export function PhpSettingsCards() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ["php", "versions"], queryFn: () => api.get<PhpVersionsDto>("/settings/php") });
  const [confirming, setConfirming] = useState<{ version: string; action: "reinstall" | "uninstall" } | null>(null);
  const [editing, setEditing] = useState<PhpVersionDto | null>(null);
  const [running, setRunning] = useState(false);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["php"] });
    void queryClient.invalidateQueries({ queryKey: ["php-versions"] });
  };
  // One job at a time from this card: no other action until it ends.
  const job = useJobAction((input: VersionJob) => {
    setRunning(true);
    const request = "changes" in input
      ? api.post<JobCreatedDto>(`/settings/php/${input.version}/extensions`, { changes: input.changes })
      : api.post<JobCreatedDto>(`/settings/php/${input.version}/${input.action}`);
    return request.catch((error: unknown) => {
      setRunning(false);
      throw error;
    });
  });
  const busy = running || job.isPending;
  const offer = useMutation({
    mutationFn: ({ version, enabled }: { version: string; enabled: boolean }) => api.post(`/settings/php/${version}/enabled`, { enabled }),
    onSettled: refresh,
  });
  const data = status.data;
  const name = confirming ? label(confirming.version) : "";

  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <CardTitle>{t("PHP versions")}</CardTitle>
        <CardDescription>
          {t("Versions from the LiteSpeed repository. Only those turned on are offered when creating or changing an environment; the environments that already use one keep it. Updates are in Updates.")}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {!data && <Skeleton className="h-40 w-full" />}
        {data && (
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader className="bg-muted">
                <TableRow>
                  <TableHead>{t("Version")}</TableHead>
                  <TableHead>{t("Environments")}</TableHead>
                  <TableHead>{t("Offered")}</TableHead>
                  <TableHead className="text-right">{t("Actions")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.versions.map((version) => (
                  <TableRow key={version.version}>
                    <TableCell>
                      <div className="flex items-center gap-2 font-medium">
                        {label(version.version)}
                        {version.webmail && <Badge variant="outline">{t("Webmail")}</Badge>}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {version.packageVersion ? <span className="font-mono">{version.packageVersion}</span> : version.available ? t("Not installed") : t("Not in the repository")}
                      </div>
                    </TableCell>
                    <TableCell>{version.installed ? version.environments : ""}</TableCell>
                    <TableCell>
                      {version.installed && (
                        <Switch
                          checked={version.enabled}
                          disabled={offer.isPending}
                          aria-label={t("Offer {{name}}", { name: label(version.version) })}
                          onCheckedChange={(enabled) => offer.mutate({ version: version.version, enabled })}
                        />
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <VersionActions
                        version={version}
                        busy={busy}
                        onExtensions={() => setEditing(version)}
                        onAction={(action) => (action === "install" ? job.mutate({ version: version.version, action }) : setConfirming({ version: version.version, action }))}
                      />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {offer.isError && <Alert variant="destructive"><AlertDescription>{offer.error.message}</AlertDescription></Alert>}
        <ActionFeedback
          action={job}
          onFinished={() => {
            setRunning(false);
            refresh();
          }}
        />
      </CardContent>

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirming?.action === "uninstall" ? t("Uninstall {{name}}?", { name }) : t("Reinstall {{name}}?", { name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirming?.action === "uninstall"
                ? t("Its packages and all its extensions are removed. It can be installed again later.")
                : t("Its packages and extensions are installed again from the repository, in the same version. Extensions turned off stay off. PHP restarts: sites are briefly interrupted.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant={confirming?.action === "uninstall" ? "destructive" : "default"}
              onClick={() => {
                if (confirming) job.mutate(confirming);
                setConfirming(null);
              }}
            >
              {confirming?.action === "uninstall" ? t("Uninstall") : t("Reinstall")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {editing && (
        <ExtensionsDialog
          version={editing}
          onClose={() => setEditing(null)}
          onSave={(changes) => {
            job.mutate({ version: editing.version, changes });
            setEditing(null);
          }}
        />
      )}
    </Card>
  );
}
