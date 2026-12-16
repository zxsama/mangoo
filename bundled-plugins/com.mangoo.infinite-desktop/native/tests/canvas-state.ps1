param([Parameter(Mandatory)][string]$Helper)
$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFile((Resolve-Path -LiteralPath $Helper).Path)
$state = [Activator]::CreateInstance($assembly.GetType('CanvasState'), $true)
function Assert-CanvasCommand([bool]$interactive, [bool]$slot, [bool]$iconic, [bool]$zoomed, [bool]$maximized, [string]$expected) {
    $actual = [string]$state.Observe($interactive, $slot, $iconic, $zoomed, $maximized)
    if ($actual -ne $expected) { throw "Expected '$expected', got '$actual'" }
}

# Initial collection and rejoining do not imply a user action.
Assert-CanvasCommand $false $true $true  $false $false ''
Assert-CanvasCommand $false $true $false $true  $false ''
Assert-CanvasCommand $true  $true $false $true  $false 'maximized'
Assert-CanvasCommand $true  $true $false $true  $false ''
Assert-CanvasCommand $true  $true $false $false $true  ''
Assert-CanvasCommand $true  $true $false $true  $true  'restored'
Assert-CanvasCommand $true  $true $false $false $false ''

# A stale frame must not revive the source. A new slot after the collapse does.
Assert-CanvasCommand $true  $true  $true  $false $false 'minimized'
if (!$state.HoldMinimized()) { throw 'Missed native minimize' }
Assert-CanvasCommand $false $true  $true  $false $false ''
if (!$state.HoldMinimized()) { throw 'Stale frame reopened a minimized window' }
Assert-CanvasCommand $false $false $true  $false $false ''
Assert-CanvasCommand $false $true  $true  $false $false ''
if ($state.HoldMinimized()) { throw 'An explicit restore was ignored' }
Assert-CanvasCommand $true  $true  $false $false $false ''

# Explicit focus can beat the layout acknowledgement of a minimize.
Assert-CanvasCommand $true  $true  $true  $false $false 'minimized'
if (!$state.HoldMinimized()) { throw 'A layout is not a restore request' }
$state.RequestRestore()
if ($state.HoldMinimized()) { throw 'User entry waited for a coalesced layout' }

# An external restore, before or after acknowledgement, locates just once.
foreach ($acknowledged in @($false, $true)) {
    Assert-CanvasCommand $true  $true  $true  $false $true  'minimized'
    if ($acknowledged) { Assert-CanvasCommand $false $false $true $false $false '' }
    Assert-CanvasCommand $false $false $false $false $false 'locate'
    Assert-CanvasCommand $false $false $false $false $false ''
    if ($state.HoldMinimized()) { throw 'Restored window still parked' }
}

Add-Type -AssemblyName System.Drawing
$fit = $assembly.GetType('CanvasMirror').GetMethod('FitSource', [Reflection.BindingFlags]'NonPublic, Static')
foreach ($source in @([Drawing.Size]::new(2256, 260), [Drawing.Size]::new(260, 2256))) {
    for ($i = 15; $i -le 160; $i++) {
        $scale = $i / 100
        $left = [Math]::Round(17.3 * $scale)
        $top = [Math]::Round(11.4 * $scale)
        $right = [Math]::Round((17.3 + $source.Width) * $scale)
        $bottom = [Math]::Round((11.4 + $source.Height) * $scale)
        $slot = [Drawing.Rectangle]::FromLTRB($left, $top, $right, $bottom)
        if ($fit.Invoke($null, @($slot, $source)) -ne $slot) { throw "Moved a rounded edge at $i%" }
    }
}
$square = [Drawing.Rectangle]::new(0, 0, 400, 400)
$actual = $fit.Invoke($null, @($square, [Drawing.Size]::new(1000, 500)))
if ($actual -ne [Drawing.Rectangle]::new(0, 100, 400, 200)) { throw 'Distorted the original aspect ratio' }

$body = $assembly.GetType('CanvasMirror').GetMethod('BodyBand', [Reflection.BindingFlags]'NonPublic, Static')
foreach ($radius in @(0, 1, 3, 8, 12)) {
    $bands = [Drawing.Rectangle[]]::new(2 * $radius + 1)
    for ($i = 0; $i -lt $radius; $i++) {
        $bands[$i] = [Drawing.Rectangle]::new($radius-$i, $i, 200-2*($radius-$i), 1)
        $bands[$bands.Length-1-$i] = [Drawing.Rectangle]::new($radius-$i, 99-$i, 200-2*($radius-$i), 1)
    }
    $bands[$radius] = [Drawing.Rectangle]::new(0, $radius, 200, 100-2*$radius)
    if ($body.Invoke($null, (,$bands)) -ne $radius) { throw "Unstable body at radius $radius" }
}
if ($body.Invoke($null, (,[Drawing.Rectangle[]]@())) -ne -1) { throw 'A fully covered window must have no body' }

$pieces = $assembly.GetType('CanvasWindow').GetMethod('Pieces')
$slot = [Activator]::CreateInstance($assembly.GetType('CanvasItem'), $true)
$slot.Radius = 12
$slot.Holes = [Drawing.Rectangle[]]@()
$slot.HoleRadii = [int[]]@()
$origin = [Drawing.Point]::Empty
if ($pieces.Invoke($null, @($square,$square,$slot,$origin,$false,0)).Length -le 1) { throw 'Lost fallback corners' }
$whole = $pieces.Invoke($null, @($square,$square,$slot,$origin,$true,0))
if ($whole.Length -ne 1 -or $whole[0] -ne $square) { throw 'Rounded source split across multiple thumbnails' }
$slot.Rect = $slot.Clip = $square
$projected = $slot.Projected($true)
if (!$projected.NeedsCutoutSwap($slot, $true)) { throw 'Live takeover can expose unfinished corner bands' }
if ($projected.NeedsCutoutSwap($slot, $false) -or $projected.NeedsCutoutSwap($projected, $true)) {
    throw 'The unchanged surface should reuse its plane'
}
$slot.Holes = [Drawing.Rectangle[]]@([Drawing.Rectangle]::new(250, 300, 150, 100))
$slot.HoleRadii = [int[]]@(8)
$cut = $pieces.Invoke($null, @($square,$square,$slot,$origin,$true,0))
if (!$cut.Length -or ($cut | Where-Object { $_.Contains(280, 350) })) { throw 'Moving document covered the map' }
if (!$projected.NeedsCutoutSwap($slot, $false)) { throw 'A new cutout must be prepared on the spare plane' }
$slot.Holes += [Drawing.Rectangle]::new(210, 124, 168, 32)
$slot.HoleRadii += 6
$glass = $pieces.Invoke($null, @($square,$square,$slot,$origin,$true,0))
if (!$glass.Length -or ($glass | Where-Object { $_.Contains(280, 140) -or $_.Contains(280, 350) })) {
    throw 'Navigation and the minimap must stay above the application'
}
$slot.Holes += [Drawing.Rectangle]::new(12, 12, 20, 20)
$slot.HoleRadii += 10
$marked = $pieces.Invoke($null, @($square,$square,$slot,$origin,$true,1))
if (!($marked | Where-Object { $_.Contains(22, 22) }) -or ($marked | Where-Object { $_.Contains(280, 350) })) {
    throw 'Projecting a selection mark must preserve the map and remove only the mark cutout'
}

$covered = $assembly.GetType('Workspace').GetMethod('Covered', [Reflection.BindingFlags]'NonPublic, Static')
$areas = [Drawing.Rectangle[]]@([Drawing.Rectangle]::new(0, 0, 2560, 1392), [Drawing.Rectangle]::new(2560, -1130, 1440, 2560))
$seam = [Drawing.Rectangle]::new(1880, 44, 1300, 900)
if (!$covered.Invoke($null, @($seam, $areas))) { throw 'Lost the portrait half of a window spanning two work areas' }
if ($covered.Invoke($null, @($seam, [Drawing.Rectangle[]]@($areas[0])))) { throw 'Entered an incompatible display' }
foreach ($y in @(-20, 510)) {
    $seam.Y = $y
    if ($covered.Invoke($null, @($seam, $areas))) { throw 'Crossed a monitor gap or taskbar' }
}
