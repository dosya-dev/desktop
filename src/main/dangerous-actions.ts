/**
 * Renderer-requested actions the main process confirms with the user itself,
 * in a native dialog, before acting.
 *
 * Bounty (desktop 3.1.10): the renderer runs remote script (the ONLYOFFICE
 * api.js), and these channels acted on a bare IPC call: app:factory-reset
 * wiped local data and relaunched, app:set-launch-at-login gave a foothold
 * persistence, updater:install forced a restart. A renderer-side modal is no
 * protection against a script in that renderer; a native dialog owned by the
 * main process is.
 *
 * Pure (the translator is injected) so node --test can load it; the Electron
 * half is confirm-action.ts.
 */
import type { MessageKey } from "../i18n/keys";

export type DangerousAction =
  | { kind: "factory-reset" }
  | { kind: "launch-at-login" }
  | { kind: "install-update"; version?: string }
  /**
   * file:open about to hand a program, script, installer, shortcut or disk
   * image to the OS (Strix #5, open-file-policy.ts). `fileName` is the
   * CLEANED name - bidi and invisible characters already stripped - so the
   * dialog shows the extension the OS will actually act on.
   */
  | { kind: "open-program"; fileName: string }
  /**
   * file:open about to hand the OS a file whose type is on neither of the
   * policy's lists (bounty 2026-12-12: the decision fails closed). Same
   * dialog, different sentence: "can run as a program" would be a guess
   * about a type we know nothing about.
   */
  | { kind: "open-unknown-type"; fileName: string }
  /**
   * sync:confirm-pending-deletion (bounty 2026-12-12). The engine holds a
   * mass local deletion back from the cloud so that a HUMAN decides; the
   * channel used to apply it on a bare IPC call, so a script in the renderer
   * could answer for them. `localPath` and `count` come from the engine's own
   * status, never from the renderer.
   */
  | { kind: "confirm-pending-deletion"; localPath: string; count: number; direction: "local" | "remote" }
  /**
   * sync:set-allow-sensitive turning ON (bounty report 2026-12-13): the pair
   * starts writing files from the server that can run code or change
   * settings here (.vscode/tasks.json, .npmrc, shell startup files:
   * sync/sensitive-path.ts). `localPath` comes from the saved config, never
   * from the renderer.
   */
  | { kind: "allow-sensitive-sync"; localPath: string };

export interface ConfirmPrompt {
  message: string;
  detail: string;
  /** [cancel, confirm]; cancel is index 0 and the default. */
  buttons: [string, string];
}

type Translate = (key: MessageKey, values?: Record<string, string | number>) => string;

/**
 * The dialog copy. Factory reset, launch at login, install update and the
 * held deletion use strings the app already ships in every language; the
 * open-program, open-unknown-type and allow-sensitive-sync strings are
 * English-only until translated (src/i18n/untranslated.json).
 */
export function promptFor(action: DangerousAction, t: Translate): ConfirmPrompt {
  const cancel = t("common.cancel");
  switch (action.kind) {
    case "factory-reset":
      return {
        message: t("settings.heading.resetAppDataQuestionSentenceCase"),
        detail: t("settings.description.signsYouOutRemovesAllLocalAppDataIncluding"),
        buttons: [cancel, t("settings.action.resetAndRestart")],
      };
    case "launch-at-login":
      return {
        message: t("common.heading.areYouSure"),
        detail: t("sync.label.startDosyaAutomaticallyWhenYouSignIn"),
        buttons: [cancel, t("sync.label.launchAtLogin")],
      };
    case "install-update":
      return {
        message: t("common.heading.areYouSure"),
        detail: action.version
          ? t("updater.message.dosyaVersionIsReadyToInstallRestartToUpdate", { version: action.version })
          : t("about.action.restartToUpdate"),
        buttons: [cancel, t("profile.action.installRestart")],
      };
    case "open-program":
      return {
        message: t("native.heading.openProgramFileName", { fileName: action.fileName }),
        detail: t("native.description.thisFileCanRunAsAProgramOnYour"),
        buttons: [cancel, t("native.action.openAnyway")],
      };
    case "open-unknown-type":
      return {
        message: t("native.heading.openProgramFileName", { fileName: action.fileName }),
        detail: t("native.description.dosyaDoesNotRecognizeThisTypeOfFileSome"),
        buttons: [cancel, t("native.action.openAnyway")],
      };
    case "confirm-pending-deletion":
      // The Sync page's own banner strings: the count and the question, then
      // the folder on a line of its own (data, not a sentence to translate),
      // then what each answer does. Cancel decides nothing - the hold stays.
      // A deletion that arrived from the server asks the other way round
      // (audit S3b): delete from this computer too?
      if (action.direction === "remote") {
        return {
          message: t("sync.description.dosyaPausedThisFolderFileWasDeletedInTheCloud", { count: action.count }),
          detail: `${action.localPath}\n\n${t("sync.description.thisUsuallyMeansSomeoneDeletedAFolderOnAnother")}`,
          buttons: [cancel, t("sync.action.deleteFromThisComputerToo")],
        };
      }
      return {
        message: t("sync.description.dosyaPausedThisFolderFileDisappearedLocallyDeleteIt", { count: action.count }),
        detail: `${action.localPath}\n\n${t("sync.description.thisUsuallyMeansADriveWasUnpluggedOrA")}`,
        buttons: [cancel, t("sync.action.deleteFromTheCloudToo")],
      };
    case "allow-sensitive-sync":
      // The folder on a line of its own (data, not a sentence to translate),
      // then what allowing does and who it trusts.
      return {
        message: t("sync.heading.allowFilesThatCanRunCodeFromTheServer"),
        detail: `${action.localPath}\n\n${t("sync.description.filesLikeVscodeTasksJsonNpmrcAndShellStartup")}`,
        buttons: [cancel, t("sync.action.allowTheseFiles")],
      };
  }
}

/** showMessageBox's answer -> did the user choose the action (never on cancel/close). */
export function confirmedBy(response: number): boolean {
  return response === 1;
}
