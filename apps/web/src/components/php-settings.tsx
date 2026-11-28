import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { JobCreatedDto, PhpExtensionState, PhpExtensionsDto, PhpVersionDto, PhpVersionsDto } from "@eaglepanel/shared";
import { useState, type ReactElement } from "react";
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
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";

const label = (version: string) => `PHP ${version[0]}.${version.slice(1)}`;

function Confirm({ trigger, title, description, action, onConfirm }: { trigger: ReactElement; title: string; description: string; action: string; onConfirm: () => void }) {
  // The trigger shows the same word as the confirming button.
  const { t } = useTranslation();
  return (
    <AlertDialog>
      <AlertDialogTrigger render={trigger}>{action}</AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("Cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A job started from a card: no other action until it ends. */
function useCardJob<T>(run: (input: T) => Promise<JobCreatedDto>) {
  const [running, setRunning] = useState(false);
  const action = useJobAction((input: T) => {
    setRunning(true);
    return run(input).catch((error: unknown) => {
      setRunning(false);
      throw error;
    });
  });
  return { action, busy: running || action.isPending, finished: () => setRunning(false) };
}

function VersionActions({ version, busy, onAction }: { version: PhpVersionDto; busy: boolean; onAction: (action: "install" | "reinstall" | "uninstall") => void }) {
  const { t } = useTranslation();
  const name = label(version.version);
  if (!version.installed) {
    return version.available ? <Button variant="outline" size="sm" disabled={busy} onClick={() => onAction("install")}>{t("Install")}</Button> : null;
  }
  const blocked = version.webmail
    ? t("The webmail runs on this PHP version")
    : version.environments > 0
      ? t("Used by {{count}} environments: change them first", { count: version.environments })
      : null;
  return (
    <div className="flex justify-end gap-2">
      <Confirm
        trigger={<Button variant="outline" size="sm" disabled={busy} />}
        title={t("Reinstall {{name}}?", { name })}
        description={t("Its packages and extensions are installed again from the repository, in the same version. Extensions turned off stay off. PHP restarts: sites are briefly interrupted.")}
        action={t("Reinstall")}
        onConfirm={() => onAction("reinstall")}
      />
      <span title={blocked ?? undefined}>
        <Confirm
          trigger={<Button variant="ghost" size="sm" disabled={busy || blocked !== null} />}
          title={t("Uninstall {{name}}?", { name })}
          description={t("Its packages and all its extensions are removed. It can be installed again later.")}
          action={t("Uninstall")}
          onConfirm={() => onAction("uninstall")}
        />
      </span>
    </div>
  );
}

function PhpVersionsCard({ data }: { data: PhpVersionsDto | undefined }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ["php"] });
  const job = useCardJob(({ version, action }: { version: string; action: "install" | "reinstall" | "uninstall" }) => api.post<JobCreatedDto>(`/settings/php/${version}/${action}`));
  const offer = useMutation({
    mutationFn: ({ version, enabled }: { version: string; enabled: boolean }) => api.post(`/settings/php/${version}/enabled`, { enabled }),
    onSettled: () => {
      refresh();
      void queryClient.invalidateQueries({ queryKey: ["php-versions"] });
    },
  });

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
                  <TableHead>{t("Installed")}</TableHead>
                  <TableHead>{t("Environments")}</TableHead>
                  <TableHead>{t("Offered")}</TableHead>
                  <TableHead className="text-right">{t("Actions")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.versions.map((version) => (
                  <TableRow key={version.version}>
                    <TableCell className="font-medium">
                      {label(version.version)}
                      {version.webmail && <Badge variant="outline" className="ml-2">{t("Webmail")}</Badge>}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {version.packageVersion ?? <span className="font-sans text-muted-foreground">{version.available ? t("Not installed") : t("Not in the repository")}</span>}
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
                      <VersionActions version={version} busy={job.busy} onAction={(action) => job.action.mutate({ version: version.version, action })} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {offer.isError && <Alert variant="destructive"><AlertDescription>{offer.error.message}</AlertDescription></Alert>}
        <ActionFeedback
          action={job.action}
          onFinished={() => {
            job.finished();
            refresh();
            void queryClient.invalidateQueries({ queryKey: ["php-versions"] });
          }}
        />
      </CardContent>
    </Card>
  );
}

type ExtensionState = "enabled" | "disabled" | "absent";

const isOn = (extension: PhpExtensionState) => extension.installed && (extension.modules.length === 0 || extension.modules.some((module) => module.enabled));

function ExtensionRow({ extension, busy, onChange }: { extension: PhpExtensionState; busy: boolean; onChange: (state: ExtensionState) => void }) {
  const { t } = useTranslation();
  const on = isOn(extension);
  const status = !extension.installed ? t("Not installed") : on ? t("On") : t("Off");
  return (
    <TableRow>
      <TableCell>
        <div className="font-medium">{extension.name}</div>
        {extension.description && <div className="text-xs text-muted-foreground">{extension.description}</div>}
        {extension.requires.length > 0 && <div className="text-xs text-muted-foreground">{t("Requires: {{list}}", { list: extension.requires.join(", ") })}</div>}
      </TableCell>
      <TableCell className="font-mono text-xs">{extension.modules.map((module) => module.name).join(", ")}</TableCell>
      <TableCell><Badge variant={on ? "default" : "outline"}>{status}</Badge></TableCell>
      <TableCell>
        <Switch
          checked={on}
          disabled={busy}
          aria-label={t("Turn on {{name}}", { name: extension.name })}
          // Without modules (pear) there is nothing to turn off: off means uninstalled.
          onCheckedChange={(next) => onChange(next ? "enabled" : extension.modules.length === 0 ? "absent" : "disabled")}
        />
      </TableCell>
      <TableCell className="text-right">
        {extension.installed && (
          <Confirm
            trigger={<Button variant="ghost" size="sm" disabled={busy} />}
            title={t("Uninstall {{name}}?", { name: extension.name })}
            description={t("Its package is removed. PHP restarts: sites are briefly interrupted.")}
            action={t("Uninstall")}
            onConfirm={() => onChange("absent")}
          />
        )}
      </TableCell>
    </TableRow>
  );
}

function PhpExtensionsCard({ versions }: { versions: PhpVersionDto[] }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const installed = versions.filter((version) => version.installed);
  const [picked, setPicked] = useState<string | null>(null);
  const version = installed.find((item) => item.version === picked)?.version ?? installed.find((item) => item.enabled)?.version ?? installed[0]?.version ?? null;
  const extensions = useQuery({
    queryKey: ["php", "extensions", version],
    queryFn: () => api.get<PhpExtensionsDto>(`/settings/php/${version}/extensions`),
    enabled: version !== null,
  });
  const job = useCardJob(({ name, state }: { name: string; state: ExtensionState }) => api.post<JobCreatedDto>(`/settings/php/${version}/extensions/${name}`, { state }));
  const items = installed.map((item) => ({ value: item.version, label: label(item.version) }));

  if (!version) return null;
  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <CardTitle>{t("PHP extensions")}</CardTitle>
        <CardDescription>
          {t("Every extension the LiteSpeed repository has for this version. Turning one on installs it if needed; turning it off keeps it installed but PHP does not load it. Each change restarts PHP: sites are briefly interrupted.")}
        </CardDescription>
        <CardAction>
          <Select items={items} value={version} onValueChange={(next) => next && setPicked(next)} disabled={job.busy}>
            <SelectTrigger className="w-28" aria-label={t("PHP version")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false} className="min-w-0">
              <SelectGroup>
                {items.map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {extensions.isPending && <Skeleton className="h-60 w-full" />}
        {extensions.isError && <Alert variant="destructive"><AlertDescription>{extensions.error.message}</AlertDescription></Alert>}
        <ActionFeedback
          action={job.action}
          onFinished={() => {
            job.finished();
            void queryClient.invalidateQueries({ queryKey: ["php", "extensions", version] });
          }}
        />
        {extensions.data && (
          <>
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader className="bg-muted">
                  <TableRow>
                    <TableHead>{t("Extension")}</TableHead>
                    <TableHead>{t("Modules")}</TableHead>
                    <TableHead>{t("Status")}</TableHead>
                    <TableHead>{t("On")}</TableHead>
                    <TableHead className="text-right">{t("Actions")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {extensions.data.extensions.map((extension) => (
                    <ExtensionRow key={extension.name} extension={extension} busy={job.busy} onChange={(state) => job.action.mutate({ name: extension.name, state })} />
                  ))}
                </TableBody>
              </Table>
            </div>
            {extensions.data.builtin.length > 0 && (
              <div className="flex flex-col gap-2">
                <p className="text-sm text-muted-foreground">{t("Built into PHP: always loaded, they cannot be turned off.")}</p>
                <div className="flex flex-wrap gap-1">
                  {extensions.data.builtin.map((name) => <Badge key={name} variant="outline" className="font-mono">{name}</Badge>)}
                </div>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** Settings › PHP: versions of the server, which ones environments can use, and their extensions. */
export function PhpSettingsCards() {
  const status = useQuery({ queryKey: ["php", "versions"], queryFn: () => api.get<PhpVersionsDto>("/settings/php") });
  return (
    <>
      <PhpVersionsCard data={status.data} />
      {status.data && <PhpExtensionsCard versions={status.data.versions} />}
    </>
  );
}
