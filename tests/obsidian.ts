export const Platform = { isAndroidApp: true };
export class TFile {}
export const requestUrl = (options: unknown) => (globalThis as any).requestUrlMock(options);

export class Notice {
  static lastMessage = "";
  constructor(message: string, _timeout?: number) { Notice.lastMessage = message; }
  hide() {}
  setMessage(_message: string) {}
}

export class Plugin {
  protocol = new Map<string, (data: Record<string, string>) => unknown>();
  constructor(public app: any) {}
  loadData() { return Promise.resolve(structuredClone(this.app.fixtureData)); }
  saveData(data: unknown) { this.app.fixtureData = structuredClone(data); return Promise.resolve(); }
  addStatusBarItem() { return { setText: (_message: string) => {} }; }
  addRibbonIcon() {}
  addCommand() {}
  addSettingTab() {}
  registerObsidianProtocolHandler(name: string, fn: (data: Record<string, string>) => unknown) {
    this.protocol.set(name, fn);
  }
}

export class PluginSettingTab {
  containerEl = { empty() {} };
  constructor(public app: unknown, _plugin: unknown) {}
}

export class Setting {
  setName() { return this; }
  setDesc() { return this; }
  setHeading() { return this; }
  addText() { return this; }
  addButton() { return this; }
  addTextArea() { return this; }
  addToggle() { return this; }
  addDropdown() { return this; }
}
