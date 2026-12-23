import { toast } from "../ui/toast";

/** What was dropped or pasted as a file. Browsers give folders too, as files that can't be read. */
export function filesFrom(data: DataTransfer | null): File[] {
  const items = [...(data?.items ?? [])].filter((item) => item.kind === "file");
  // Without this list there is nothing that tells a folder from a file.
  if (!items.length) return [...(data?.files ?? [])];
  const files = items.filter((item) => !item.webkitGetAsEntry?.()?.isDirectory);
  if (files.length < items.length) toast("Folders can't be uploaded. Pack one into a single file first, such as a zip.");
  return files.flatMap((item) => item.getAsFile() ?? []);
}
