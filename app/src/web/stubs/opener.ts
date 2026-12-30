// The web version opens links in a new browser tab.
export async function openUrl(url: string): Promise<void> {
  window.open(url, "_blank", "noopener");
}
