Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$iconDir = Join-Path $root "icons"
if (-not (Test-Path $iconDir)) { New-Item -ItemType Directory -Path $iconDir | Out-Null }

function New-RoundRect([int]$x, [int]$y, [int]$w, [int]$h, [int]$rad) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $rad * 2
    $p.AddArc($x, $y, $d, $d, 180, 90)
    $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $p.CloseFigure()
    return $p
}

$S = 1024
$bmp = New-Object System.Drawing.Bitmap $S, $S
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::Transparent)

# 圆角底板 + 蓝紫渐变
$bg = New-RoundRect 0 0 $S $S 220
$rect = New-Object System.Drawing.Rectangle 0, 0, $S, $S
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $rect,
    [System.Drawing.Color]::FromArgb(255, 79, 118, 255),
    [System.Drawing.Color]::FromArgb(255, 142, 92, 246),
    135)
$g.FillPath($brush, $bg)

# 三条声波
$white = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
$bars = @(
    @(298, 430, 92, 164),
    @(466, 246, 92, 532),
    @(634, 366, 92, 292)
)

foreach ($b in $bars) {
    $x = [int]$b[0]; $y = [int]$b[1]; $w = [int]$b[2]; $h = [int]$b[3]
    $path = New-RoundRect $x $y $w $h 46
    $g.FillPath($white, $path)
    $path.Dispose()
}

$g.Dispose()

foreach ($size in @(128, 48, 32, 16)) {
    $out = New-Object System.Drawing.Bitmap $size, $size
    $og = [System.Drawing.Graphics]::FromImage($out)
    $og.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $og.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $og.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $og.Clear([System.Drawing.Color]::Transparent)
    $og.DrawImage($bmp, 0, 0, $size, $size)
    $og.Dispose()
    $out.Save((Join-Path $iconDir "$size.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $out.Dispose()
}

$bmp.Dispose()
Write-Output "icons written to $iconDir"
