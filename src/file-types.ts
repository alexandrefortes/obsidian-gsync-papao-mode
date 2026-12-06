export const FILE_TYPES = [
  { key: "markdown", label: "Markdown", extensions: "md" },
  { key: "audio", label: "Audio", extensions: "aac aif aiff amr flac m4a m4b mp3 oga ogg opus wav weba wma" },
  { key: "video", label: "Video", extensions: "3g2 3gp avi flv m4v mkv mov mp4 mpeg mpg ogv webm wmv" },
  { key: "image", label: "Images", extensions: "apng avif bmp gif heic heif ico jfif jpeg jpg png svg tif tiff webp" },
] as const;

export type FileTypes = Record<typeof FILE_TYPES[number]["key"], boolean>;

export function fileTypeSettings(input?: Partial<FileTypes>): FileTypes {
  return {
    markdown: input?.markdown !== false,
    audio: input?.audio !== false,
    video: input?.video !== false,
    image: input?.image !== false,
  };
}

export function fileTypeFilter(types: FileTypes = fileTypeSettings()): (path: string) => boolean {
  const allowed = new Set(FILE_TYPES.filter(group => types[group.key]).flatMap(group => group.extensions.split(" ")));
  return (path) => {
    const dot = path.lastIndexOf(".");
    return dot > path.lastIndexOf("/") + 1 && allowed.has(path.slice(dot + 1).toLowerCase());
  };
}
