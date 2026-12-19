param([Parameter(Mandatory)][string]$Executable, [Parameter(Mandatory)][string]$Icon, [Parameter(Mandatory)][string]$Version)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class Branding {
  const int IconType = 3, GroupType = 14, VersionType = 16;
  const ushort English = 1033;
  delegate bool NameCallback(IntPtr module, IntPtr type, IntPtr name, IntPtr context);
  delegate bool LanguageCallback(IntPtr module, IntPtr type, IntPtr name, ushort language, IntPtr context);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr LoadLibraryEx(string path, IntPtr file, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeLibrary(IntPtr module);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool EnumResourceNames(IntPtr module, IntPtr type, NameCallback callback, IntPtr context);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool EnumResourceLanguages(IntPtr module, IntPtr type, IntPtr name, LanguageCallback callback, IntPtr context);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr BeginUpdateResource(string path, bool deleteExisting);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool UpdateResource(IntPtr update, IntPtr type, IntPtr name, ushort language, byte[] data, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool EndUpdateResource(IntPtr update, bool discard);

  sealed class Entry { public int Type; public string Name; public int Id; public ushort Language; }

  static void Check(bool done) { if (!done) throw new Win32Exception(Marshal.GetLastWin32Error()); }

  static List<Entry> Existing(string path) {
    var entries = new List<Entry>();
    IntPtr module = LoadLibraryEx(path, IntPtr.Zero, 0x22);
    Check(module != IntPtr.Zero);
    try {
      foreach (int type in new[] { IconType, GroupType, VersionType }) {
        int current = type;
        EnumResourceNames(module, (IntPtr)type, (m, t, name, c) => {
          bool numeric = ((ulong)name.ToInt64() >> 16) == 0;
          string text = numeric ? null : Marshal.PtrToStringUni(name);
          int id = numeric ? name.ToInt32() : 0;
          EnumResourceLanguages(module, (IntPtr)current, name, (m2, t2, n2, language, c2) => {
            entries.Add(new Entry { Type = current, Name = text, Id = id, Language = language });
            return true;
          }, IntPtr.Zero);
          return true;
        }, IntPtr.Zero);
      }
    } finally { FreeLibrary(module); }
    return entries;
  }

  static byte[] Block(string key, ushort valueLength, ushort kind, byte[] value, params byte[][] children) {
    var stream = new MemoryStream();
    var writer = new BinaryWriter(stream);
    writer.Write((ushort)0); writer.Write(valueLength); writer.Write(kind);
    writer.Write(Encoding.Unicode.GetBytes(key + "\0"));
    while (stream.Length % 4 != 0) writer.Write((byte)0);
    writer.Write(value);
    foreach (byte[] child in children) {
      while (stream.Length % 4 != 0) writer.Write((byte)0);
      writer.Write(child);
    }
    byte[] result = stream.ToArray();
    BitConverter.GetBytes((ushort)result.Length).CopyTo(result, 0);
    return result;
  }

  static byte[] Text(string key, string value) {
    return Block(key, (ushort)(value.Length + 1), 1, Encoding.Unicode.GetBytes(value + "\0"));
  }

  static byte[] VersionBlock(string version, string file) {
    var parts = new Version(version);
    uint high = ((uint)parts.Major << 16) | (uint)parts.Minor, low = (uint)Math.Max(parts.Build, 0) << 16;
    var fixedInfo = new MemoryStream();
    var writer = new BinaryWriter(fixedInfo);
    foreach (uint value in new uint[] { 0xFEEF04BD, 0x10000, high, low, high, low, 0x3F, 0, 0x40004, 1, 0, 0, 0 }) writer.Write(value);
    byte[] strings = Block("040904B0", 0, 1, new byte[0], Text("CompanyName", "OpenOx"), Text("FileDescription", "OpenOx"), Text("FileVersion", version),
      Text("InternalName", "OpenOx"), Text("LegalCopyright", "OpenOx contributors. Apache License 2.0."), Text("OriginalFilename", file), Text("ProductName", "OpenOx"), Text("ProductVersion", version));
    return Block("VS_VERSION_INFO", 52, 0, fixedInfo.ToArray(), Block("StringFileInfo", 0, 1, new byte[0], strings),
      Block("VarFileInfo", 0, 1, new byte[0], Block("Translation", 4, 0, new byte[] { 0x09, 0x04, 0xB0, 0x04 })));
  }

  public static void Apply(string executable, string icon, string version) {
    List<Entry> existing = Existing(executable);
    byte[] ico = File.ReadAllBytes(icon);
    int count = BitConverter.ToUInt16(ico, 4);
    var group = new MemoryStream();
    group.Write(ico, 0, 6);
    IntPtr update = BeginUpdateResource(executable, false);
    Check(update != IntPtr.Zero);
    bool complete = false;
    try {
      foreach (Entry entry in existing) {
        IntPtr name = entry.Name == null ? (IntPtr)entry.Id : Marshal.StringToHGlobalUni(entry.Name);
        try { Check(UpdateResource(update, (IntPtr)entry.Type, name, entry.Language, null, 0)); }
        finally { if (entry.Name != null) Marshal.FreeHGlobal(name); }
      }
      for (int index = 0; index < count; index++) {
        int header = 6 + index * 16;
        byte[] image = new byte[BitConverter.ToInt32(ico, header + 8)];
        Array.Copy(ico, BitConverter.ToInt32(ico, header + 12), image, 0, image.Length);
        group.Write(ico, header, 12);
        group.Write(BitConverter.GetBytes((ushort)(index + 1)), 0, 2);
        Check(UpdateResource(update, (IntPtr)IconType, (IntPtr)(index + 1), English, image, image.Length));
      }
      byte[] directory = group.ToArray(), details = VersionBlock(version, Path.GetFileName(executable));
      Check(UpdateResource(update, (IntPtr)GroupType, (IntPtr)1, English, directory, directory.Length));
      Check(UpdateResource(update, (IntPtr)VersionType, (IntPtr)1, English, details, details.Length));
      complete = true;
    } finally { Check(EndUpdateResource(update, !complete)); }
  }
}
'@
[Branding]::Apply((Resolve-Path -LiteralPath $Executable).Path, (Resolve-Path -LiteralPath $Icon).Path, $Version)
