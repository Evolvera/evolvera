export interface SecretInputUI {
  custom<T>(factory: (tui: unknown, theme: SecretInputTheme, keybindings: SecretInputKeybindings, done: (value: T) => void) => SecretInputComponent): Promise<T | undefined>;
}

interface SecretInputTheme {
  fg(color: string, value: string): string;
}

interface SecretInputKeybindings {
  matches(data: string, action: string): boolean;
}

interface SecretInputComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
}

export async function requestSecret(ui: SecretInputUI, signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  let secret = "";
  const result = await ui.custom<string | null>((_tui, theme, keybindings, done) => ({
    render(width) {
      const title = theme.fg("accent", "Gateway device credential");
      const prompt = theme.fg("text", "Credential: ");
      const masked = "•".repeat([...secret].length);
      const line = `${title}\n${prompt}${masked}`;
      return line.split("\n").map((part) => part.length > width ? part.slice(0, width) : part);
    },
    handleInput(data) {
      if (keybindings.matches(data, "tui.select.cancel")) {
        secret = "";
        done(null);
        return;
      }
      if (keybindings.matches(data, "tui.select.confirm")) {
        done(secret);
        return;
      }
      if (data === "\u007f" || data === "\b") {
        secret = [...secret].slice(0, -1).join("");
        return;
      }
      if ([...data].every((character) => character >= " " && character !== "\u007f")) secret += data;
    },
    invalidate() {},
  }), { signal });
  return result ?? undefined;
}
