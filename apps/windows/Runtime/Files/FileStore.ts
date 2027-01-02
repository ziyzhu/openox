export const FileStore = {
  numberedFilenames(name: string, limit = 99) {
    const dot = name.lastIndexOf(".");
    const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    return Array.from({ length: limit - 1 }, (_, index) => `${stem} ${index + 2}${extension}`);
  },
};
