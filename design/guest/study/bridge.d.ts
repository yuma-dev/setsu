interface Window {
    mixStudy?: {
      studio: { style: string;
        builder: {
          body: string[]; head: string[]; mount: string[]; finish: string[]; swatches: string[];
          presets: Record<string,string>; image(code: string): string; finishInfo(code: string): {name:string; color:string};
        };
        search(query: string): {name:string; source:string; match:string}[]; sets: Record<string, Record<string, string>>; show(style: string, bank?: number): void };
      connect: (receive: (event: string, payload?: unknown) => void) => {
        close(): void;
        edit(id: string, change: { level?: number; isMuted?: boolean }, mixId?: string, master?: boolean): void;
      };
    };
}
