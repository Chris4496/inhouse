// Moves files and folders to the Windows Recycle Bin through
// Microsoft.VisualBasic.FileIO.FileSystem, so the user can restore them from
// the Recycle Bin just as in File Explorer.
//
// The assistant's delete tool runs this. It runs as a plain Node process, so
// Electron's shell.trashItem is out of its reach.
//
// Compiled on Windows with .NET Framework 4.x csc.exe (C# 5 syntax).
// Usage: trash <path>...

using System;
using System.IO;
using System.Text;
using Microsoft.VisualBasic.FileIO;

internal static class TrashHelper
{
	public static int Main(string[] args)
	{
		Console.OutputEncoding = new UTF8Encoding(false);

		foreach (string arg in args)
		{
			if (arg == "--version")
			{
				Console.WriteLine("trash for Inhouse (Windows Recycle Bin)");
				return 0;
			}
		}

		if (args.Length == 0)
		{
			Console.Error.WriteLine("usage: trash <path>...");
			return 2;
		}

		bool failed = false;
		foreach (string rawPath in args)
		{
			try
			{
				string fullPath = Path.GetFullPath(rawPath);
				if (Directory.Exists(fullPath))
				{
					FileSystem.DeleteDirectory(
						fullPath,
						UIOption.OnlyErrorDialogs,
						RecycleOption.SendToRecycleBin,
						UICancelOption.ThrowException);
				}
				else if (File.Exists(fullPath))
				{
					FileSystem.DeleteFile(
						fullPath,
						UIOption.OnlyErrorDialogs,
						RecycleOption.SendToRecycleBin,
						UICancelOption.ThrowException);
				}
				else
				{
					Console.Error.WriteLine("trash: " + rawPath + ": no such file or directory");
					failed = true;
				}
			}
			catch (Exception ex)
			{
				Console.Error.WriteLine("trash: " + rawPath + ": " + ex.Message);
				failed = true;
			}
		}

		return failed ? 1 : 0;
	}
}
