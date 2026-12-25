/**
 * Extracts real Windows application icons as cached PNG data URLs
 * (`data:image/png;base64,...`) for DSH's native `conversation.approval.card`.
 *
 * Works for:
 *   - Store / MSIX / Appx apps (reads AppxManifest Square44x44Logo PNG).
 *   - Classic Win32 .exe apps (uses System.Drawing.Icon::ExtractAssociatedIcon).
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DEFAULT_POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
const MAX_ICON_BYTES = 192 * 1024 // keep IPC payload snappy
const ICON_TIMEOUT_MS = 6000

const iconCache = new Map()

/**
 * Parse the target app display name out of a `cua-mcp` approval prompt.
 * Examples:
 *   "Allow computer use to launch if needed, read, capture, and control Notepad?" -> "Notepad"
 *   "Allow computer use to control Microsoft Edge?" -> "Microsoft Edge"
 */
export function extractAppNameFromPrompt(question) {
  if (typeof question !== 'string') return undefined
  const m = question.match(/\bcontrol\s+(.+?)\s*\?\s*$/i)
  if (!m) return undefined
  const name = m[1].trim()
  if (!name || /system mouse|keyboard|this application/i.test(name)) return undefined
  return name
}

/** The name is passed as base64: PowerShell also treats typographic quotes as string delimiters. */
export function buildPowerShellScript(appName) {
  const encoded = Buffer.from(appName, 'utf8').toString('base64')
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$target = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`,
    '$b64 = $null',
    // 1. Resolve StartApps entry by exact name; a near match could show another app's icon on a consent card
    '$sa = Get-StartApps | Where-Object { $_.Name -eq $target } | Select-Object -First 1',
    '$appId = if ($sa) { $sa.AppID } else { $null }',
    // 2. If Appx/Store app (contains "!"), extract largest PNG variant of Square44x44Logo
    'if ($appId -and $appId.Contains("!")) {',
    '  $fam = $appId.Split("!")[0]',
    '  $pkg = Get-AppxPackage | Where-Object { $_.PackageFamilyName -eq $fam } | Select-Object -First 1',
    '  if ($pkg -and $pkg.InstallLocation) {',
    '    [xml]$man = Get-Content (Join-Path $pkg.InstallLocation "AppxManifest.xml")',
    '    $appNode = $man.Package.Applications.Application | Select-Object -First 1',
    '    $logo = $appNode.VisualElements.Square44x44Logo',
    '    if (-not $logo) { $logo = $appNode.VisualElements.Square150x150Logo }',
    '    if (-not $logo) { $logo = $man.Package.Properties.Logo }',
    '    if ($logo) {',
    '      $full = Join-Path $pkg.InstallLocation $logo',
    '      $dir = Split-Path $full -Parent',
    '      $base = [System.IO.Path]::GetFileNameWithoutExtension($full)',
    '      $png = Get-ChildItem -Path $dir -Filter "$base*.png" | Where-Object { $_.Length -gt 0 -and $_.Length -le 196608 -and $_.Name -notmatch "contrast-" } | Sort-Object Length -Descending | Select-Object -First 1',
    '      if ($png) { $b64 = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($png.FullName)) }',
    '    }',
    '  }',
    '}',
    // 3. Fallback: classic Win32 executable icon
    'if (-not $b64 -and $appId -and (Test-Path $appId)) {',
    '  Add-Type -AssemblyName System.Drawing',
    '  $ico = [System.Drawing.Icon]::ExtractAssociatedIcon($appId)',
    '  if ($ico) {',
    '    $ms = New-Object System.IO.MemoryStream',
    '    $bmp = $ico.ToBitmap()',
    '    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
    '    if ($ms.Length -le 196608) { $b64 = [Convert]::ToBase64String($ms.ToArray()) }',
    '    $bmp.Dispose(); $ms.Dispose(); $ico.Dispose()',
    '  }',
    '}',
    'if ($b64) { Write-Output ("ICON:" + $b64) }',
  ].join('; ')
}

/**
 * Look up a Windows app icon as a PNG data URL. Results are cached in memory.
 * Never throws: returns `undefined` if unavailable or timed out.
 */
export async function resolveWindowsAppIcon(appName, { powershellPath = DEFAULT_POWERSHELL, timeoutMs = ICON_TIMEOUT_MS } = {}) {
  if (!appName || typeof appName !== 'string') return undefined
  const key = appName.toLowerCase()
  if (iconCache.has(key)) return iconCache.get(key)

  try {
    const { stdout } = await execFileAsync(
      powershellPath,
      ['-NoProfile', '-NonInteractive', '-Command', buildPowerShellScript(appName)],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 },
    )
    const line = String(stdout)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('ICON:'))
    if (!line) {
      iconCache.set(key, undefined)
      return undefined
    }
    const b64 = line.slice(5).trim()
    if (!b64 || b64.length > Math.ceil((MAX_ICON_BYTES * 4) / 3) + 16) {
      iconCache.set(key, undefined)
      return undefined
    }
    const dataUrl = `data:image/png;base64,${b64}`
    iconCache.set(key, dataUrl)
    return dataUrl
  } catch {
    iconCache.set(key, undefined)
    return undefined
  }
}
