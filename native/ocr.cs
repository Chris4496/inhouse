// Text recognition for images, using the OCR engine built into Windows 10/11
// (Windows.Media.Ocr.OcrEngine).
//
// pi's read tool runs `tesseract <image> stdout --psm 6` when the model
// cannot see images. This program is installed under that name and accepts the
// same arguments, so the tool works without bundling Tesseract and its language
// data. Recognition runs on the device; nothing is sent anywhere.
//
// Compiled on Windows with .NET Framework 4.x csc.exe (C# 5 syntax).
// Usage: tesseract <image> stdout [options ignored]

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using Windows.Foundation;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;
using Windows.Storage;
using Windows.Storage.Streams;

internal static class OcrHelper
{
	private static int Fail(string message)
	{
		Console.Error.WriteLine("ocr: " + message);
		return 1;
	}

	private static T Await<T>(IAsyncOperation<T> operation)
	{
		using (var done = new ManualResetEventSlim(false))
		{
			operation.Completed = delegate { done.Set(); };
			if (operation.Status == AsyncStatus.Started) done.Wait();
			return operation.GetResults();
		}
	}

	private static OcrEngine CreateEngine()
	{
		OcrEngine engine = OcrEngine.TryCreateFromUserProfileLanguages();
		if (engine != null) return engine;
		var available = OcrEngine.AvailableRecognizerLanguages;
		if (available != null && available.Count > 0)
		{
			return OcrEngine.TryCreateFromLanguage(available[0]);
		}
		return null;
	}

	public static int Main(string[] args)
	{
		Console.OutputEncoding = new UTF8Encoding(false);

		string imagePath = null;
		foreach (string arg in args)
		{
			if (arg == "--version")
			{
				Console.WriteLine("tesseract-compatible OCR for Inhouse (Windows OCR)");
				return 0;
			}
			if (imagePath == null && !arg.StartsWith("-"))
			{
				imagePath = arg;
			}
		}

		if (string.IsNullOrEmpty(imagePath))
		{
			return Fail("usage: tesseract <image> stdout");
		}

		string fullPath;
		try
		{
			fullPath = Path.GetFullPath(imagePath);
		}
		catch (Exception ex)
		{
			return Fail("invalid path: " + ex.Message);
		}

		if (!File.Exists(fullPath))
		{
			return Fail("cannot open image: " + imagePath);
		}

		OcrEngine engine = CreateEngine();
		if (engine == null)
		{
			return Fail("no Windows OCR language pack is installed");
		}

		try
		{
			StorageFile file = Await(StorageFile.GetFileFromPathAsync(fullPath));
			using (IRandomAccessStream stream = Await(file.OpenAsync(FileAccessMode.Read)))
			{
				BitmapDecoder decoder = Await(BitmapDecoder.CreateAsync(stream));
				uint width = decoder.OrientedPixelWidth;
				uint height = decoder.OrientedPixelHeight;
				uint maxDim = OcrEngine.MaxImageDimension;
				var transform = new BitmapTransform();
				if (width > maxDim || height > maxDim)
				{
					double scale = Math.Min((double)maxDim / width, (double)maxDim / height);
					transform.ScaledWidth = Math.Max(1u, (uint)(width * scale));
					transform.ScaledHeight = Math.Max(1u, (uint)(height * scale));
				}

				using (SoftwareBitmap bitmap = Await(decoder.GetSoftwareBitmapAsync(
					BitmapPixelFormat.Bgra8,
					BitmapAlphaMode.Premultiplied,
					transform,
					ExifOrientationMode.RespectExifOrientation,
					ColorManagementMode.DoNotColorManage)))
				{
					OcrResult result = Await(engine.RecognizeAsync(bitmap));
					var lines = new List<string>();
					foreach (OcrLine line in result.Lines)
					{
						if (!string.IsNullOrWhiteSpace(line.Text))
						{
							lines.Add(line.Text);
						}
					}
					Console.WriteLine(string.Join("\n", lines.ToArray()));
				}
			}
			return 0;
		}
		catch (Exception ex)
		{
			return Fail("recognition failed: " + ex.Message);
		}
	}
}
