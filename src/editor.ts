import * as vscode from "vscode";
import { COMMANDS, COMMAND_ACTIONS, type DiffThisCommand } from "./commands.ts";
import { buildDiffTitle, buildDocumentLabels } from "./core/labels.ts";
import { assessSourceSize } from "./core/limits.ts";
import {
  type DocumentLabel,
  type DocumentLabelInput,
  type DiffThisRejection,
  type SnapshotInput,
} from "./core/model.ts";
import { collectSelectionText } from "./core/selection.ts";
import { SnapshotStore } from "./core/snapshotStore.ts";
import { DIFF_THIS_SCHEME, DiffThisContentProvider } from "./provider.ts";

interface OpenDocumentItem extends vscode.QuickPickItem {
  readonly document: vscode.TextDocument;
  readonly sourceLabel: string;
}

interface TemporaryComparison {
  readonly tab: vscode.Tab;
  readonly source: vscode.TextDocument;
  readonly column: vscode.ViewColumn | undefined;
  readonly selections: readonly vscode.Selection[];
}

export class DiffThisController implements vscode.Disposable {
  readonly #store = new SnapshotStore();
  readonly #provider = new DiffThisContentProvider(this.#store);
  readonly #openSnapshotIds = new Map<string, string>();
  #leftSnapshotId: string | undefined;
  #leftMarker: vscode.Disposable | undefined;
  #cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  #statusMessage: vscode.Disposable | undefined;
  #pending: Promise<void> = Promise.resolve();
  #disposed = false;
  #temporary: TemporaryComparison | undefined;

  constructor(context: vscode.ExtensionContext) {
    context.subscriptions.push(
      vscode.workspace.registerTextDocumentContentProvider(DIFF_THIS_SCHEME, this.#provider),
      vscode.workspace.onDidOpenTextDocument((document) => this.#trackOpenDocument(document)),
      vscode.workspace.onDidCloseTextDocument((document) => this.#trackClosedDocument(document)),
      vscode.window.tabGroups.onDidChangeTabs((event) => this.#trackTabs(event)),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.#updateEditorContext()),
    );
    for (const [id, action] of Object.entries(COMMAND_ACTIONS)) {
      context.subscriptions.push(
        vscode.commands.registerCommand(id, (...args: unknown[]) => this.run(action, args)),
      );
    }
    context.subscriptions.push(this);
    this.#updateEditorContext();
  }

  run(command: DiffThisCommand, args: readonly unknown[]): Promise<void> {
    const operation = this.#pending.then(() => this.#execute(command, args));
    this.#pending = operation.catch(() => undefined);
    return operation;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#cleanupTimer) clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    this.#statusMessage?.dispose();
    this.#statusMessage = undefined;
    this.#openSnapshotIds.clear();
    this.#setLeft(undefined);
    this.#temporary = undefined;
    this.#updateEditorContext();
    this.#store.clear();
  }

  async #execute(command: DiffThisCommand, args: readonly unknown[]): Promise<void> {
    if (this.#disposed) return;
    // The title toolbar passes the editor group in addition to the resource URI.
    const titleAction = command === "inspectLeft" || command === "compareSelectionWithLeft" || command === "swapSides";
    const group = args.at(-1);
    const fromTitle = titleAction && typeof group === "object" && group !== null &&
      "groupId" in group && Number.isInteger(group.groupId) && Object.keys(group).length === 1;
    const inputs = fromTitle ? args.slice(0, -1) : args;
    if (inputs.length > 1 || (inputs.length === 1 && !(inputs[0] instanceof vscode.Uri))) {
      this.#warn("invalid-command-arguments");
      return;
    }
    try {
      if (command === "compareSelectionWithClipboard") await this.#compareSelectionWithClipboard();
      else if (command === "useSelectionAsLeft") await this.#captureLeft();
      else if (command === "compareSelectionWithLeft") await this.#compareSelectionWithLeft();
      else if (command === "compareFileWithClipboard") await this.#compareFileWithClipboard();
      else if (command === "compareOpenFiles") await this.#compareOpenFiles();
      else if (command === "compareVisibleEditors") await this.#compareVisibleEditors(false);
      else if (command === "toggleTemporary") {
        if (this.#temporary) await this.#closeTemporary();
        else await this.#compareVisibleEditors(true);
      }
      else if (command === "closeTemporary") await this.#closeTemporary();
      else if (command === "swapSides") await this.#swapSides();
      else if (command === "clearLeft") this.#clearLeft();
      else if (command === "inspectLeft") await this.#inspectLeft();
    } catch {
      this.#warn("operation-failed");
    }
  }

  #clearMarker(): void {
    this.#leftMarker?.dispose();
    this.#leftMarker = undefined;
  }

  #markLeft(source: vscode.TextDocument, ranges: vscode.Range[]): void {
    const highlight = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor("editor.findMatchHighlightBackground"),
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    const paint = () => {
      for (const editor of vscode.window.visibleTextEditors) {
        if (editor.document === source) editor.setDecorations(highlight, ranges);
      }
    };
    const first = ranges[0];
    const lastLine = first.end.line - (first.end.character === 0 ? 1 : 0);
    const label = ranges.length > 1 ? ranges.length + " selections"
      : first.start.line === lastLine ? "line " + (lastLine + 1)
      : `lines ${first.start.line + 1}–${lastLine + 1}`;
    this.#leftMarker = vscode.Disposable.from(
      highlight,
      vscode.languages.registerCodeLensProvider({ scheme: source.uri.scheme, language: source.languageId }, {
        provideCodeLenses: document => document === source ? [new vscode.CodeLens(new vscode.Range(first.start, first.start), {
          title: `Left selection · ${label}   Clear capture`,
          command: COMMANDS.clearLeft,
          tooltip: "Clear the left side saved by Diff This",
        })] : [],
      }),
      vscode.window.onDidChangeVisibleTextEditors(paint),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
        if (document === source && contentChanges.length) this.#clearMarker();
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        if (document === source) this.#clearMarker();
      }),
    );
    paint();
  }

  #setLeft(id: string | undefined): void {
    this.#clearMarker();
    this.#leftSnapshotId = id;
    void vscode.commands.executeCommand("setContext", "diffThis.hasLeft", Boolean(id));
  }

  #clearLeft(): void {
    if (this.#leftSnapshotId) this.#store.remove(this.#leftSnapshotId);
    this.#setLeft(undefined);
    this.#scheduleCleanup();
    this.#statusMessage?.dispose();
    this.#statusMessage = vscode.window.setStatusBarMessage("Diff This: Left capture cleared.", 2_000);
  }

  async #inspectLeft(): Promise<void> {
    const snapshot = this.#leftSnapshotId ? this.#store.get(this.#leftSnapshotId) : undefined;
    if (!snapshot) { this.#warn("missing-left"); return; }
    const size = new TextEncoder().encode(snapshot.text).byteLength;
    const editor = vscode.window.activeTextEditor;
    const canCompare = editor?.selections.some((selection) => !selection.isEmpty);
    const choice = await vscode.window.showQuickPick([
      ...(canCompare ? [{ label: "Compare with Current Selection", compare: true }] : []),
      { label: "Clear Capture", description: "Keep open comparisons", compare: false },
    ], {
      title: snapshot.label,
      placeHolder: `${size.toLocaleString()} UTF-8 bytes · Captured ${new Date(snapshot.createdAt).toLocaleString()}`,
    });
    if (!choice) return;
    if (!choice.compare) this.#clearLeft();
    else if (editor === vscode.window.activeTextEditor) await this.#compareSelectionWithLeft();
  }

  #visibleEditors(): vscode.TextEditor[] {
    const result: vscode.TextEditor[] = [];
    const keys = new Set<string>();
    for (const editor of [...vscode.window.visibleTextEditors].sort((left, right) => (left.viewColumn ?? 0) - (right.viewColumn ?? 0))) {
      const key = editor.document.uri.toString();
      const tab = vscode.window.tabGroups.all.find((group) => group.viewColumn === editor.viewColumn)?.activeTab;
      if (!editor.document.isClosed && editor.document.uri.scheme !== DIFF_THIS_SCHEME &&
        tab?.input instanceof vscode.TabInputText && tab.input.uri.toString() === key && !keys.has(key)) {
        keys.add(key);
        result.push(editor);
      }
    }
    return result;
  }

  async #compareVisibleEditors(temporary: boolean): Promise<void> {
    const source = vscode.window.activeTextEditor;
    const editors = this.#visibleEditors();
    if (editors.length < 2 || !source) {
      void vscode.window.showInformationMessage("Show two different text documents in separate editor groups first.");
      return;
    }
    let selected = editors;
    if (editors.length > 2) {
      const labels = this.#labelsForDocuments(editors.map((editor) => editor.document));
      const picked = await vscode.window.showQuickPick(editors.map((editor, index) => ({ label: labels[index].label, description: `Column ${editor.viewColumn}`, editor })), {
        canPickMany: true, title: "Compare Visible Editors", placeHolder: "Select exactly two documents; columns determine left and right",
      });
      if (!picked) return;
      if (picked.length !== 2) {
        void vscode.window.showInformationMessage("Choose exactly two different visible documents.");
        return;
      }
      selected = picked.map((item) => item.editor).sort((left, right) => (left.viewColumn ?? 0) - (right.viewColumn ?? 0));
    }
    const visible = this.#visibleEditors();
    if (selected.some((editor) => !visible.includes(editor))) {
      void vscode.window.showInformationMessage("The visible editors changed. Choose them again.");
      return;
    }
    const labels = this.#labelsForDocuments(selected.map((editor) => editor.document));
    const inputs = selected.map((editor, index): SnapshotInput => ({ text: editor.document.getText(), label: labels[index].label, languageId: editor.document.languageId, sourceKind: "document" }));
    const origin = { source: source.document, column: source.viewColumn, selections: [...source.selections] };
    const tab = await this.#openComparison(inputs[0], inputs[1], temporary);
    if (temporary && tab) {
      this.#temporary = { tab, ...origin };
      this.#updateEditorContext();
    }
  }

  #updateEditorContext(): void {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const comparison = !this.#disposed && input instanceof vscode.TabInputTextDiff
      && this.#provider.snapshotId(input.original) && this.#provider.snapshotId(input.modified);
    void vscode.commands.executeCommand("setContext", "diffThis.comparisonActive", Boolean(comparison));
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
    if (this.#temporary && !tabs.some((tab) => sameDiffTab(tab, this.#temporary?.tab))) this.#temporary = undefined;
    void vscode.commands.executeCommand("setContext", "diffThis.temporaryActive", Boolean(this.#temporary && sameDiffTab(vscode.window.tabGroups.activeTabGroup.activeTab, this.#temporary.tab)));
  }

  async #closeTemporary(): Promise<void> {
    const temporary = this.#temporary;
    if (!temporary) return;
    const liveTab = vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((tab) => sameDiffTab(tab, temporary.tab));
    if (!liveTab) {
      this.#temporary = undefined;
      this.#updateEditorContext();
      return;
    }
    if (!await vscode.window.tabGroups.close(liveTab, true)) return;
    this.#temporary = undefined;
    this.#updateEditorContext();
    if (!temporary.source.isClosed) {
      const editor = await vscode.window.showTextDocument(temporary.source, { viewColumn: temporary.column, preserveFocus: false });
      editor.selections = temporary.selections.map((selection) => new vscode.Selection(
        temporary.source.validatePosition(selection.anchor), temporary.source.validatePosition(selection.active),
      ));
    }
  }

  async #swapSides(): Promise<void> {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (!(tab?.input instanceof vscode.TabInputTextDiff)) {
      void vscode.window.showInformationMessage("Open a Diff This comparison before swapping sides.");
      return;
    }
    const leftId = this.#provider.snapshotId(tab.input.original);
    const rightId = this.#provider.snapshotId(tab.input.modified);
    const left = leftId ? this.#store.get(leftId) : undefined;
    const right = rightId ? this.#store.get(rightId) : undefined;
    if (!left || !right) {
      void vscode.window.showInformationMessage("This comparison is not owned by Diff This.");
      return;
    }
    const temporary = this.#temporary && sameDiffTab(this.#temporary.tab, tab) ? this.#temporary : undefined;
    const replacement = await this.#openComparison(right, left, Boolean(temporary), tab.group.viewColumn);
    if (!replacement) return;
    if (temporary) this.#temporary = { ...temporary, tab: replacement };
    await vscode.window.tabGroups.close(tab, true);
    this.#updateEditorContext();
  }

  async #compareSelectionWithClipboard(): Promise<void> {
    const selected = this.#activeSelection();
    if (!selected.ok) {
      this.#warn(selected.reason);
      return;
    }
    const clipboard = await vscode.env.clipboard.readText();
    if (clipboard.length === 0) {
      this.#warn("empty-clipboard");
      return;
    }
    await this.#openComparison(
      {
        text: selected.text,
        label: `Selection: ${selected.documentLabel}`,
        languageId: selected.document.languageId,
        sourceKind: "selection",
      },
      {
        text: clipboard,
        label: "Clipboard",
        languageId: selected.document.languageId,
        sourceKind: "clipboard",
      },
    );
  }

  async #captureLeft(): Promise<void> {
    const selected = this.#activeSelection();
    if (!selected.ok) {
      this.#warn(selected.reason);
      return;
    }
    const input: SnapshotInput = {
      text: selected.text,
      label: `Left Selection: ${selected.documentLabel}`,
      languageId: selected.document.languageId,
      sourceKind: "selection",
    };
    const version = selected.document.version;
    if (!await this.#approveSizes([input], "Capture Anyway")) return;
    const created = this.#store.replaceRetained(this.#leftSnapshotId, input);
    if (!created.ok) {
      this.#warn("snapshot-capacity");
      return;
    }
    this.#setLeft(created.snapshots[0].id);
    if (!this.#disposed && !selected.document.isClosed && selected.document.version === version) {
      this.#markLeft(selected.document, selected.ranges);
    }
    this.#scheduleCleanup();
    this.#statusMessage?.dispose();
    const name = selected.documentLabel.replaceAll("$(", "\\$(");
    this.#statusMessage = vscode.window.setStatusBarMessage(
      `Diff This: Captured ${name} on the left. Select text to compare.`,
      4_000,
    );
  }

  async #compareSelectionWithLeft(): Promise<void> {
    const left = this.#leftSnapshotId ? this.#store.get(this.#leftSnapshotId) : undefined;
    if (!left) {
      this.#setLeft(undefined);
      this.#warn("missing-left");
      return;
    }
    const selected = this.#activeSelection();
    if (!selected.ok) {
      this.#warn(selected.reason);
      return;
    }
    const opened = await this.#openComparison(
      {
        text: left.text,
        label: left.label,
        languageId: left.languageId,
        sourceKind: left.sourceKind,
      },
      {
        text: selected.text,
        label: `Selection: ${selected.documentLabel}`,
        languageId: selected.document.languageId,
        sourceKind: "selection",
      },
    );
    if (opened) this.#clearMarker();
  }

  async #compareFileWithClipboard(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      this.#warn("no-editor");
      return;
    }
    const clipboard = await vscode.env.clipboard.readText();
    if (clipboard.length === 0) {
      this.#warn("empty-clipboard");
      return;
    }
    const label = this.#labelsForDocuments([editor.document])[0].label;
    await this.#openComparison(
      {
        text: editor.document.getText(),
        label,
        languageId: editor.document.languageId,
        sourceKind: "document",
      },
      {
        text: clipboard,
        label: "Clipboard",
        languageId: editor.document.languageId,
        sourceKind: "clipboard",
      },
    );
  }

  async #compareOpenFiles(): Promise<void> {
    const documents = this.#openTextDocuments();
    if (documents.length < 2) {
      this.#warn("not-enough-open-documents");
      return;
    }
    const labels = this.#labelsForDocuments(documents);
    const labelByKey = new Map(labels.map((label) => [label.key, label]));
    const items: OpenDocumentItem[] = documents.map((document) => {
      const key = document.uri.toString();
      const source = labelByKey.get(key) ?? { key, label: this.#basename(document.uri) };
      return {
        label: source.label,
        description: source.description,
        detail: document.isDirty ? `${document.languageId} · Unsaved changes` : document.languageId,
        document,
        sourceLabel: source.label,
      };
    }).sort((left, right) => left.label.localeCompare(right.label) || (left.description ?? "").localeCompare(right.description ?? ""));

    const left = await vscode.window.showQuickPick(items, {
      ignoreFocusOut: true,
      matchOnDescription: true,
      matchOnDetail: true,
      placeHolder: "Select the left document",
    });
    if (!left) return;
    const right = await vscode.window.showQuickPick(items.filter((item) => item.document !== left.document), {
      ignoreFocusOut: true,
      matchOnDescription: true,
      matchOnDetail: true,
      placeHolder: "Select the right document",
    });
    if (!right) return;

    await this.#openComparison(
      {
        text: left.document.getText(),
        label: left.sourceLabel,
        languageId: left.document.languageId,
        sourceKind: "document",
      },
      {
        text: right.document.getText(),
        label: right.sourceLabel,
        languageId: right.document.languageId,
        sourceKind: "document",
      },
    );
  }

  #activeSelection():
    | {
        readonly ok: true;
        readonly text: string;
        readonly document: vscode.TextDocument;
        readonly documentLabel: string;
        readonly ranges: vscode.Range[];
      }
    | { readonly ok: false; readonly reason: Extract<DiffThisRejection, "no-editor" | "empty-selection" | "invalid-selection"> } {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return { ok: false, reason: "no-editor" };
    const document = editor.document;
    const selected = collectSelectionText(
      document.getText(),
      editor.selections.map((selection) => ({
        anchor: document.offsetAt(selection.anchor),
        active: document.offsetAt(selection.active),
      })),
      document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n",
    );
    if (!selected.ok) return selected;
    return {
      ok: true,
      text: selected.text,
      ranges: selected.ranges.map(range => new vscode.Range(document.positionAt(range.start), document.positionAt(range.end))),
      document,
      documentLabel: this.#labelsForDocuments([document])[0].label,
    };
  }

  async #openComparison(
    left: SnapshotInput,
    right: SnapshotInput,
    temporary = false,
    viewColumn = temporary ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
  ): Promise<vscode.Tab | undefined> {
    if (!await this.#approveSizes([left, right], "Compare Anyway")) return;
    const created = this.#store.createMany([left, right]);
    if (!created.ok) {
      this.#warn("snapshot-capacity");
      return;
    }
    const [leftSnapshot, rightSnapshot] = created.snapshots;
    const leftUri = this.#provider.uriFor(leftSnapshot.id);
    const rightUri = this.#provider.uriFor(rightSnapshot.id);
    this.#scheduleCleanup();
    try {
      await this.#prepareVirtualDocument(leftUri, leftSnapshot.languageId);
      await this.#prepareVirtualDocument(rightUri, rightSnapshot.languageId);
      await vscode.commands.executeCommand(
        "vscode.diff",
        leftUri,
        rightUri,
        buildDiffTitle(leftSnapshot.label, rightSnapshot.label),
        { preview: false, viewColumn },
      );
      return vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((tab) =>
        tab.input instanceof vscode.TabInputTextDiff && tab.input.original.toString() === leftUri.toString() && tab.input.modified.toString() === rightUri.toString());
    } catch {
      this.#store.remove(leftSnapshot.id);
      this.#store.remove(rightSnapshot.id);
      this.#scheduleCleanup();
      throw new Error("Diff This could not open the native diff editor.");
    }
  }

  async #prepareVirtualDocument(uri: vscode.Uri, languageId: string | undefined): Promise<void> {
    const document = await vscode.workspace.openTextDocument(uri);
    if (languageId && document.languageId !== languageId) {
      await vscode.languages.setTextDocumentLanguage(document, languageId);
    }
  }

  async #approveSizes(inputs: readonly SnapshotInput[], action: string): Promise<boolean> {
    const assessments = inputs.map((input) => assessSourceSize(input.text));
    if (assessments.some((assessment) => assessment.level === "blocked")) {
      this.#warn("source-too-large");
      return false;
    }
    if (assessments.some((assessment) => assessment.level === "warning")) {
      const choice = await vscode.window.showWarningMessage(
        "Diff This is about to keep text larger than 2 MiB in memory for this comparison.",
        { modal: true },
        action,
      );
      return choice === action;
    }
    return true;
  }

  #openTextDocuments(): vscode.TextDocument[] {
    const uriStrings = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputText) uriStrings.add(tab.input.uri.toString());
        else if (tab.input instanceof vscode.TabInputTextDiff) {
          uriStrings.add(tab.input.original.toString());
          uriStrings.add(tab.input.modified.toString());
        }
      }
    }
    return vscode.workspace.textDocuments.filter(
      (document) => !document.isClosed
        && document.uri.scheme !== DIFF_THIS_SCHEME
        && uriStrings.has(document.uri.toString()),
    );
  }

  #labelsForDocuments(documents: readonly vscode.TextDocument[]): readonly DocumentLabel[] {
    const inputs: DocumentLabelInput[] = documents.map((document) => {
      const folder = vscode.workspace.getWorkspaceFolder(document.uri);
      return {
        key: document.uri.toString(),
        basename: this.#basename(document.uri),
        workspaceRelative: folder ? vscode.workspace.asRelativePath(document.uri, true) : undefined,
        scheme: document.uri.scheme,
      };
    });
    return buildDocumentLabels(inputs);
  }

  #basename(uri: vscode.Uri): string {
    const segments = uri.path.split("/").filter(Boolean);
    return segments.at(-1) || (uri.scheme === "untitled" ? "Untitled" : `${uri.scheme} document`);
  }

  #trackOpenDocument(document: vscode.TextDocument): void {
    this.#retainUri(document.uri);
  }

  #retainUri(uri: vscode.Uri): void {
    const id = this.#provider.snapshotId(uri);
    const key = uri.toString();
    if (!id || this.#openSnapshotIds.has(key)) return;
    if (this.#store.retain(id)) this.#openSnapshotIds.set(key, id);
    this.#scheduleCleanup();
  }

  #trackClosedDocument(document: vscode.TextDocument): void {
    this.#releaseKey(document.uri.toString());
  }

  // onDidCloseTextDocument can lag minutes behind a closed tab, so release snapshots once no tab shows them.
  #trackTabs(event: vscode.TabChangeEvent): void {
    for (const tab of event.opened) for (const uri of tabUris(tab)) this.#retainUri(uri);
    if (event.closed.length !== 0) {
      const shown = new Set(vscode.window.tabGroups.all.flatMap((group) => group.tabs).flatMap(tabUris).map(String));
      for (const tab of event.closed) {
        for (const uri of tabUris(tab)) if (!shown.has(uri.toString())) this.#releaseKey(uri.toString());
      }
    }
    this.#updateEditorContext();
  }

  #releaseKey(key: string): void {
    const id = this.#openSnapshotIds.get(key);
    if (!id) return;
    this.#openSnapshotIds.delete(key);
    this.#store.release(id);
    this.#scheduleCleanup();
  }

  #scheduleCleanup(): void {
    if (this.#cleanupTimer) clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    const next = this.#store.nextExpiryAt();
    if (next === undefined || this.#disposed) return;
    const delay = Math.max(0, Math.min(0x7fff_ffff, next - Date.now()));
    this.#cleanupTimer = setTimeout(() => {
      this.#cleanupTimer = undefined;
      this.#store.prune();
      this.#scheduleCleanup();
    }, delay);
  }

  #warn(reason: DiffThisRejection): void {
    const messages: Record<DiffThisRejection, string> = {
      "no-editor": "Open a text editor before running Diff This.",
      "empty-selection": "Select text before running this Diff This command.",
      "invalid-selection": "Diff This could not read the current selections safely.",
      "empty-clipboard": "Copy text to the clipboard before running this command.",
      "missing-left": "Use Selection as Left Side before comparing with the left side.",
      "source-too-large": "Diff This supports text sources up to 16 MiB.",
      "snapshot-capacity": "Close an existing Diff This editor before starting another comparison.",
      "not-enough-open-documents": "Open at least two text documents before comparing open files.",
      "invalid-command-arguments": "Diff This commands do not accept arguments.",
      "operation-failed": "Diff This could not open this comparison.",
    };
    void vscode.window.showWarningMessage(messages[reason]);
  }
}

function sameDiffTab(left: vscode.Tab | undefined, right: vscode.Tab | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.input instanceof vscode.TabInputTextDiff && right.input instanceof vscode.TabInputTextDiff) {
    return left.input.original.toString() === right.input.original.toString()
      && left.input.modified.toString() === right.input.modified.toString();
  }
  return false;
}

function tabUris(tab: vscode.Tab): vscode.Uri[] {
  if (tab.input instanceof vscode.TabInputText) return [tab.input.uri];
  if (tab.input instanceof vscode.TabInputTextDiff) return [tab.input.original, tab.input.modified];
  return [];
}
