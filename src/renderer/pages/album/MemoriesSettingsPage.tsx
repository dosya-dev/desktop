// Album > Photos > Memories settings (/album/photos/memories): the person's own
// switch for Memories and what they hid, each with "Show again". Everything
// here is per person: nobody else's Memories change. Ported from
// apps/web/src/pages/album/memories-settings.tsx - keep the two in step.
import { useId, type ReactNode } from "react";
import { Link, Navigate } from "react-router-dom";
import { toast } from "sonner";
import { ArrowLeft, Images, RefreshCw } from "lucide-react";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { memoryKeyLabel } from "@/components/album/memories/memoryTitle";
import { useAlbumMemoriesEnabled, useAlbumStatus } from "@/lib/use-album-enabled";
import { useMemoryPrefs, useMemoryWrites } from "@/lib/use-memories";
import { isForbidden } from "@/lib/album-api";
import { useWorkspace } from "@/lib/workspace-context";
import { useLocale, useT } from "@/lib/i18n";

const outlineButton =
  "shrink-0 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-[var(--color-bg-secondary)] disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-primary)]";

function Section({ title, empty, children }: { title: string; empty: boolean; children: ReactNode }) {
  const t = useT();
  return (
    <section className="flex flex-col gap-2">
      <h2 className="m-0 text-sm font-semibold">{title}</h2>
      {empty ? <p className="m-0 text-sm text-[var(--color-text-muted)]">{t("album.memories.noneHidden")}</p> : children}
    </section>
  );
}

function HiddenRow({ label, onShow, busy }: { label: string; onShow: () => void; busy: boolean }) {
  const t = useT();
  const id = useId();
  return (
    <li className="flex items-center gap-3 border-b py-2 last:border-b-0" style={{ borderColor: "var(--color-border)" }}>
      <span id={id} className="min-w-0 flex-1 truncate text-sm">{label}</span>
      <button type="button" className={outlineButton} style={{ borderColor: "var(--color-border)" }} aria-describedby={id} disabled={busy} onClick={onShow}>
        {t("album.memories.showAgain")}
      </button>
    </li>
  );
}

function HiddenPhoto({ id, name, onShow, busy }: { id: string; name: string; onShow: () => void; busy: boolean }) {
  const t = useT();
  const nameId = useId();
  return (
    <li className="flex flex-col gap-2" data-file-id={id}>
      <div className="aspect-square overflow-hidden rounded-md bg-[var(--color-bg-tertiary)]">
        <FilePreviewImage
          fileId={id}
          fileName={name}
          size={256}
          alt=""
          className="h-full w-full object-cover"
          fallback={<div className="flex h-full w-full items-center justify-center"><Images size={22} className="text-[var(--color-text-muted)]" aria-hidden="true" /></div>}
        />
      </div>
      <span id={nameId} className="sr-only">{name}</span>
      <button type="button" className={outlineButton} style={{ borderColor: "var(--color-border)" }} aria-describedby={nameId} disabled={busy} onClick={onShow}>
        {t("album.memories.showAgain")}
      </button>
    </li>
  );
}

export function MemoriesSettingsPage() {
  const t = useT();
  const { locale } = useLocale();
  const status = useAlbumStatus();
  const memoriesOn = useAlbumMemoriesEnabled();
  const wsId = useWorkspace().active?.id ?? "";
  const prefs = useMemoryPrefs(wsId || null, memoriesOn);
  const writes = useMemoryWrites(wsId);

  if (status !== "loading" && !memoriesOn) return <Navigate to="/album/photos" replace />;

  const fail = () => toast.error(t("common.error.somethingWentWrong"));
  const run = (p: Promise<unknown>) => { p.catch(fail); };
  const busy = writes.undismiss.isPending || writes.unhideFiles.isPending;

  let body: ReactNode;
  if (status === "loading" || prefs.isPending) {
    body = (
      <div className="flex flex-col gap-3" aria-busy="true">
        <div className="h-16 animate-pulse rounded-xl bg-[var(--color-bg-secondary)]" />
        <div className="h-24 animate-pulse rounded-xl bg-[var(--color-bg-secondary)]" />
      </div>
    );
  } else if (prefs.isError) {
    body = isForbidden(prefs.error) ? (
      <p className="m-0 text-sm text-[var(--color-text-secondary)]" data-testid="memories-no-access">{t("album.memories.settingsNoAccess")}</p>
    ) : (
      <div className="flex flex-col items-start gap-3" data-testid="memories-settings-error">
        <p className="m-0 text-sm">{t("album.memories.settingsError")}</p>
        <button type="button" className={`flex items-center gap-1.5 ${outlineButton}`} style={{ borderColor: "var(--color-border)" }} onClick={() => void prefs.refetch()}>
          <RefreshCw size={12} /> {t("common.action.tryAgain")}
        </button>
      </div>
    );
  } else {
    const p = prefs.data;
    const on = !p.memories_off;
    body = (
      <div className="flex flex-col gap-8">
        <div className="flex items-start gap-4 rounded-xl border p-4" style={{ borderColor: "var(--color-border)" }}>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span id="memories-show-label" className="text-sm font-medium">{t("album.memories.show")}</span>
            <span id="memories-show-hint" className="text-xs text-[var(--color-text-muted)]">{t("album.memories.showHint")}</span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={on}
            aria-labelledby="memories-show-label"
            aria-describedby="memories-show-hint"
            data-testid="memories-switch"
            disabled={writes.setOff.isPending}
            onClick={() => run(writes.setOff.mutateAsync(on))}
            className={`relative h-6 w-11 shrink-0 rounded-full transition-colors motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-primary)] disabled:opacity-60 ${on ? "bg-[var(--color-primary)]" : "bg-[var(--color-input-border)]"}`}
          >
            <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-[var(--color-bg)] shadow transition-[inset-inline-start] motion-reduce:transition-none ${on ? "start-[22px]" : "start-0.5"}`} />
          </button>
        </div>

        <Section title={t("album.memories.hiddenMemories")} empty={p.dismissed.length === 0}>
          <ul className="m-0 list-none p-0" data-testid="hidden-memories">
            {p.dismissed.map((d) => (
              <HiddenRow key={d.key} label={memoryKeyLabel(d.key, locale)} busy={busy} onShow={() => run(writes.undismiss.mutateAsync(d.key))} />
            ))}
          </ul>
        </Section>

        <Section title={t("album.memories.hiddenDays")} empty={p.hidden_days.length === 0}>
          <ul className="m-0 list-none p-0" data-testid="hidden-days">
            {p.hidden_days.map((md) => (
              <HiddenRow key={md} label={memoryKeyLabel(`day:${md}`, locale)} busy={busy} onShow={() => run(writes.undismiss.mutateAsync(`day:${md}`))} />
            ))}
          </ul>
        </Section>

        <Section title={t("album.memories.hiddenPhotos")} empty={p.hidden_files.length === 0}>
          <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-3 p-0" data-testid="hidden-photos">
            {p.hidden_files.map((f) => (
              <HiddenPhoto key={f.id} id={f.id} name={f.name} busy={busy} onShow={() => run(writes.unhideFiles.mutateAsync([f.id]))} />
            ))}
          </ul>
        </Section>
      </div>
    );
  }

  return (
    <div className="flex max-w-2xl flex-col gap-5 px-7 py-5">
      <Link to="/album/photos" className="inline-flex w-fit items-center gap-1.5 text-sm text-[var(--color-text-secondary)] hover:text-[var(--color-text)]">
        <ArrowLeft size={16} className="rtl:-scale-x-100" aria-hidden="true" /> {t("common.heading.photos")}
      </Link>
      <h1 className="m-0 text-2xl font-semibold">{t("album.memories.settings")}</h1>
      {body}
    </div>
  );
}
