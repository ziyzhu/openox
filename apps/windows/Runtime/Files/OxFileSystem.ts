export const OxFileSystem = {
  textPageJS: String.raw`const __fsTextPage = (lines, page) => {
  const hints = (page.diagnostics ?? []).map(({ path, message }) => '[' + path + ': ' + message + ']');
  if (page.truncated) hints.push('[Results incomplete.]');
  if (page.nextCursor != null) hints.push('[Continue with cursor: ' + JSON.stringify(page.nextCursor) + ']');
  return [lines.join('\n'), hints.join('\n')].filter(Boolean).join('\n\n');
};
const __nativeFS = (operation, value) => __oxCall('ox.fs.' + operation, value);`,

  fragments: {
    "ox.fs.stat": "(value) => __nativeFS('stat', __oxOptions(value, 'ox.fs.stat'))",
    "ox.fs.ls": String.raw`async (value) => {
    const page = await __nativeFS('list', __oxOptions(value, 'ox.fs.ls'));
    const lines = page.items.map(item => item.name + (item.type === 'directory' ? '/' : ''));
    return __fsTextPage(lines.length ? lines : ['(empty directory)'], page);
  }`,
    "ox.fs.read": String.raw`async (value) => {
    const page = await __nativeFS('read', __oxOptions(value, 'ox.fs.read'));
    if (page.type === 'image') return page;
    if (page.unsupported) return page.unsupported;
    const hints = page.diagnostics.map(entry => '[' + entry.message + ']');
    if (page.nextOffset != null) hints.push('[More lines in file. Use offset=' + page.nextOffset + ' to continue.]');
    if (page.nextByteOffset != null) hints.push('[More bytes in file. Use byteOffset=' + page.nextByteOffset + ' to continue.]');
    return hints.length ? page.text + '\n\n' + hints.join('\n') : page.text;
  }`,
    "ox.fs.attach": "(value) => __nativeFS('attach', __oxOptions(value, 'ox.fs.attach'))",
    "ox.fs.write": String.raw`async (value) => {
    await __nativeFS('write', __oxOptions(value, 'ox.fs.write'));
    return 'Successfully wrote to ' + value.path;
  }`,
    "ox.fs.edit": String.raw`async (value) => {
    await __nativeFS('edit', __oxOptions(value, 'ox.fs.edit'));
    return 'Successfully replaced ' + value.edits.length + ' block(s) in ' + value.path + '.';
  }`,
    "ox.fs.rm": "(value) => __nativeFS('rm', __oxOptions(value, 'ox.fs.rm'))",
    "ox.fs.mkdir": "(value) => __nativeFS('mkdir', __oxOptions(value, 'ox.fs.mkdir'))",
    "ox.fs.move": "(value) => __nativeFS('move', __oxOptions(value, 'ox.fs.move'))",
    "ox.fs.copy": "(value) => __nativeFS('copy', __oxOptions(value, 'ox.fs.copy'))",
    "ox.fs.find": String.raw`async (value) => {
    const page = await __nativeFS('glob', __oxOptions(value, 'ox.fs.find'));
    return __fsTextPage(page.paths.length ? page.paths : ['No files found matching pattern'], page);
  }`,
    "ox.fs.grep": String.raw`async (value) => {
    const page = await __nativeFS('grep', __oxOptions(value, 'ox.fs.grep'));
    const lines = page.matches.flatMap(({ path, line, text, before, after }) => [
      ...before.map((text, i) => path + '-' + (line - before.length + i) + '- ' + text),
      path + ':' + line + ': ' + text,
      ...after.map((text, i) => path + '-' + (line + i + 1) + '- ' + text),
    ]);
    return __fsTextPage(lines.length ? lines : ['No matches found'], page);
  }`,
  } as Record<string, string>,
};
