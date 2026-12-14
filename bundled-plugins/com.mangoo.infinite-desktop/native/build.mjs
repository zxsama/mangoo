import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

if (process.platform !== 'win32' || process.arch !== 'x64' || !process.argv[2]) {
  throw new Error('Build the Windows x64 desktop helper with node native/build.mjs <output.exe>');
}

const source = path.dirname(fileURLToPath(import.meta.url));
const output = path.resolve(process.argv[2]);
const framework = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const metadata = path.join(process.env['ProgramFiles(x86)'], 'Windows Kits', '10', 'UnionMetadata');
const sdk = readdirSync(metadata)
  .filter(name => /^10\.0\.\d+\.\d+$/.test(name) && existsSync(path.join(metadata, name, 'Windows.winmd')))
  .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
if (!sdk) throw new Error('Install the Windows 10 SDK (19041 or later) with Windows.winmd');
mkdirSync(path.dirname(output), { recursive: true });
// Embed the same Phosphor artwork as the renderer in the trusted native UI.
// Geometry, not a font or a system shell icon, remains crisp at every DPI.
const icons = ['ArrowLeft','ArrowUp','Check','Desktop','File','Folder','HardDrive','LinkSimple','MagnifyingGlass','SquaresFour','TrayArrowDown','AppWindow','X',
  'Minus','ArrowsOutSimple','ArrowsInSimple','DotsThree'];
const shapes = await Promise.all(icons.map(async name => {
  const { [name + 'Icon']: Icon } = await import('@phosphor-icons/react/dist/csr/' + name);
  const svg = renderToStaticMarkup(createElement(Icon, { weight: 'bold' }));
  const paths = Array.from(svg.matchAll(/<path d="([^"]+)"/g), match => match[1]);
  // Fail the build if an upstream icon starts using unsupported SVG elements.
  if (!paths.length || /<(?:circle|ellipse|rect|polyline|polygon|line|g)\b/.test(svg)) throw Error('Unsupported picker artwork: ' + name);
  return '<PathGeometry x:Key="Icon' + name + '" FillRule="Nonzero" Figures="' + paths.join(' ') + '"/>';
}));
const scratch = mkdtempSync(path.join(os.tmpdir(), 'mangoo-picker-art-'));
const artwork = path.join(scratch, 'PickerIcons.xaml');
try {
  writeFileSync(artwork, '<ResourceDictionary xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">' + shapes.join('\n') + '</ResourceDictionary>');
  const result = spawnSync(path.join(framework, 'csc.exe'), [
    '/nologo', '/target:exe', '/platform:x64', '/optimize+', '/utf8output',
    '/reference:System.Windows.Forms.dll', '/reference:System.Web.Extensions.dll', '/reference:System.Drawing.dll', '/reference:System.Management.dll',
    '/reference:System.Xaml.dll',
    ...['WindowsBase', 'PresentationCore', 'PresentationFramework'].map(name => '/reference:' + path.join(framework, 'WPF', name + '.dll')),
    '/reference:System.Runtime.WindowsRuntime.dll', '/reference:System.Runtime.dll',
    '/reference:' + path.join(metadata, sdk, 'Windows.winmd'), '/out:' + output,
    '/resource:' + artwork + ',PickerIcons.xaml',
    ...readdirSync(source).filter(file => file.endsWith('.xaml')).sort().map(file => '/resource:' + path.join(source, file) + ',' + file),
    ...readdirSync(source).filter(file => file.endsWith('.cs')).sort().map(file => path.join(source, file)),
  ], { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
