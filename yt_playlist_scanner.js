from pathlib import Path

ps1 = r'''$ErrorActionPreference = 'Stop'

$sourceUrl = 'https://raw.githubusercontent.com/zidamn/Network_Rules/main/yt_playlist_scanner.js'
$outputName = 'yt_playlist_scanner_v2.4.21.user.js'

Write-Host "Downloading the original userscript from:"
Write-Host $sourceUrl

$response = Invoke-WebRequest -Uri $sourceUrl -UseBasicParsing -Headers @{
    'Cache-Control' = 'no-cache'
}
$content = [string]$response.Content
$content = $content -replace "`r`n", "`n"

if ($content -notmatch '(?m)^// @version\s+2\.4\.20\s*$') {
    throw 'The upstream file is not version 2.4.20. No file was written; review the upstream changes before adapting this patch.'
}

function Replace-Once {
    param(
        [string]$Source,
        [string]$Old,
        [string]$New,
        [string]$Label
    )

    $matchCount = [regex]::Matches($Source, [regex]::Escape($Old)).Count
    if ($matchCount -ne 1) {
        throw "$Label: expected exactly one source match, found $matchCount. No output file was written."
    }
    return $Source.Replace($Old, $New)
}

# Bump the userscript metadata and runtime fallback version.
$content = Replace-Once $content "// @version      2.4.20" "// @version      2.4.21" 'Userscript version'
$content = Replace-Once $content "|| '2.4.20');" "|| '2.4.21');" 'Runtime version'

# Add styling for the review filter.
$old = @'
      #ytpa-panel .ytpa-list { padding-top:4px; }
'@
$new = @'
      #ytpa-panel .ytpa-list { padding-top:4px; }
      #ytpa-panel .ytpa-review-filter { display:block; width:100%; margin:8px 0 4px; color:inherit; background:var(--yt-spec-base-background,#fff); border:1px solid var(--yt-spec-10-percent-layer,#aaa); border-radius:5px; font:inherit; padding:5px; }
'@
$content = Replace-Once $content $old $new 'Review filter CSS'

# Add the review filter to the panel.
$old = @'
    const emptyList = makeElement('div', { class: 'ytpa-empty' }, ['No results yet.']);
    const list = makeElement('div', { class: 'ytpa-list', id: 'ytpa-list' }, [emptyList]);
    const attentionSummary = makeElement('summary', { id:'ytpa-attention-summary' }, ['Videos to review']);
    const attention = makeElement('details', { id:'ytpa-attention', open:'' }, [attentionSummary, list]);
'@
$new = @'
    const reviewFilter = makeElement('select', {
      id: 'ytpa-review-filter', class: 'ytpa-review-filter',
      'aria-label': 'Filter videos to review'
    }, [
      makeElement('option', { value: 'all' }, ['All needing review (issues + membership unknown)']),
      makeElement('option', { value: 'hidden' }, ['Membership unknown / not observed only']),
      makeElement('option', { value: 'unavailable' }, ['Deleted / private / unavailable only']),
      makeElement('option', { value: 'other' }, ['Restricted / unverified only'])
    ]);
    const emptyList = makeElement('div', { class: 'ytpa-empty' }, ['No results yet.']);
    const list = makeElement('div', { class: 'ytpa-list', id: 'ytpa-list' }, [emptyList]);
    const attentionSummary = makeElement('summary', { id:'ytpa-attention-summary' }, ['Videos to review']);
    const attention = makeElement('details', { id:'ytpa-attention', open:'' }, [attentionSummary, reviewFilter, list]);
'@
$content = Replace-Once $content $old $new 'Review filter DOM'

$old = @'
      attentionSummary,
      budgetStatus,
'@
$new = @'
      attentionSummary,
      reviewFilter,
      budgetStatus,
'@
$content = Replace-Once $content $old $new 'Review filter UI binding'

$old = @'
    ui.manager.addEventListener('toggle', renderArchiveManager);
'@
$new = @'
    ui.manager.addEventListener('toggle', renderArchiveManager);
    ui.reviewFilter.addEventListener('change', renderUI);
'@
$content = Replace-Once $content $old $new 'Review filter event listener'

# Explain playable snapshots that were not observed in the latest playlist scan.
$old = @'
  function removalIneligibilityReason(item) {
    if (item.identityConflict) return 'Automatic removal is disabled because the playlist-item ID and video ID conflict with another saved snapshot. Run a fresh scan to resolve the identifiers.';
    if (!hasRemovalIdentity(item)) return 'Automatic removal is disabled: this entry has no usable video ID or playlist-item ID. It cannot be matched safely to a playlist row; remove it manually on YouTube.';
    if (item.videoId && item.classificationVersion !== CLASSIFICATION_VERSION) return 'Not eligible for removal: this previous result needs a fresh check with the updated classifier. Use “Check stale videos”.';
    if (item.status === 'unknown') return 'Not eligible for removal: availability could not be verified. Use “Force full check” to retry; the reason above explains what failed.';
    return 'Not included in removal because this may be a restriction rather than confirmed unavailability.';
  }
'@
$new = @'
  function removalIneligibilityReason(item) {
    if (item.identityConflict) return 'Automatic removal is disabled because the playlist-item ID and video ID conflict with another saved snapshot. Run a fresh scan to resolve the identifiers.';
    if (!hasRemovalIdentity(item)) return 'Automatic removal is disabled: this entry has no usable video ID or playlist-item ID. It cannot be matched safely to a playlist row; remove it manually on YouTube.';
    if (item.videoId && item.classificationVersion !== CLASSIFICATION_VERSION) return 'Not eligible for removal: this previous result needs a fresh check with the updated classifier. Use “Check stale videos”.';
    if (item.status === 'unknown') return 'Not eligible for removal: availability could not be verified. Use “Force full check” to retry; the reason above explains what failed.';
    if (item.status === 'available' && item.membershipState !== 'confirmed-present') return 'Last checked as Available, but this snapshot was not observed in the latest playlist scan. Click “Check stale videos” to recheck availability; this cannot establish whether it was removed from the playlist elsewhere.';
    return 'Not included in removal because this may be a restriction rather than confirmed unavailability.';
  }
'@
$content = Replace-Once $content $old $new 'Missing available snapshot explanation'

# Include all snapshots not confirmed present in the review list, with filters.
$old = @'
    ui.list.replaceChildren();
    const detailItems = items.filter(item => isDetailStatus(item.status) && !isAgeGateRecord(item)).sort((a, b) => a.playlistIndex - b.playlistIndex);
    ui.attention.hidden = detailItems.length === 0;
    ui.attentionSummary.textContent = `Videos to review (${detailItems.length})`;
    if (!detailItems.length) {
      ui.list.appendChild(makeTextElement('div', 'ytpa-empty', items.length ? 'No video details need attention. Age-restricted videos and membership uncertainty are summarized above.' : 'No archived entries.'));
      return;
    }
'@
$new = @'
    ui.list.replaceChildren();
    const isHiddenOrMissing = item => item.membershipState !== 'confirmed-present';
    const isReviewCandidate = item => (isDetailStatus(item.status) && !isAgeGateRecord(item)) || isHiddenOrMissing(item);
    const allReviewItems = items.filter(isReviewCandidate).sort((a, b) => a.playlistIndex - b.playlistIndex);
    const activeFilter = ui.reviewFilter?.value || 'all';
    const detailItems = allReviewItems.filter(item => {
      if (activeFilter === 'hidden') return isHiddenOrMissing(item);
      if (activeFilter === 'unavailable') return hasUnavailableClassification(item);
      if (activeFilter === 'other') return isDetailStatus(item.status) && !hasUnavailableClassification(item) && !isAgeGateRecord(item);
      return true;
    });
    ui.attention.hidden = allReviewItems.length === 0;
    ui.attentionSummary.textContent = activeFilter === 'all'
      ? `Videos to review (${allReviewItems.length})`
      : `Videos to review (${detailItems.length} of ${allReviewItems.length})`;
    if (!detailItems.length) {
      ui.list.appendChild(makeTextElement('div', 'ytpa-empty', allReviewItems.length
        ? 'No videos match this filter.'
        : items.length ? 'No video details need attention.' : 'No archived entries.'));
      return;
    }
'@
$content = Replace-Once $content $old $new 'Review list filtering'

# Do not display a meaningless YouTube reason for an available video.
$old = @'
      main.appendChild(makeTextElement('div', 'ytpa-reason', `Reason: ${item.statusReason || 'No reason supplied by YouTube.'}`));
'@
$new = @'
      if (item.status !== 'available' || item.statusReason) {
        main.appendChild(makeTextElement('div', 'ytpa-reason', `Reason: ${item.statusReason || 'No reason supplied by YouTube.'}`));
      }
'@
$content = Replace-Once $content $old $new 'Available video reason display'

# Manual "Check stale videos" runs recheck snapshots absent from the latest scan,
# regardless of the normal availability cooldown. Automatic scans retain their limits.
$old = @'
      const due = eligible.filter(items => (hiddenNoticeRefresh && unobserved(items)) ||
'@
$new = @'
      const due = eligible.filter(items => ((hiddenNoticeRefresh || !automatic) && unobserved(items)) ||
'@
$content = Replace-Once $content $old $new 'Manual missing-snapshot recheck'

# Match the newer YouTube header elements in hidden-video notice detection.
$old = @'
      const playlistContainer = closestComposed(notice, 'ytd-playlist-video-list-renderer, ytd-playlist-header-renderer, ytd-browse[page-subtype="playlist"]');
      if (!playlistContainer || !isVisible(playlistContainer)) continue;
      const texts = [notice, ...deepQueryAll('yt-formatted-string, #message, span', notice)];
'@
$new = @'
      const playlistContainer = closestComposed(notice, 'ytd-playlist-video-list-renderer, ytd-playlist-header-renderer, yt-page-header-view-model, yt-page-header-renderer, ytd-browse[page-subtype="playlist"]');
      if (!playlistContainer || !isVisible(playlistContainer)) continue;
      const texts = [notice, ...deepQueryAll('yt-formatted-string, #message, span, .yt-core-attributed-string', notice)];
'@
$content = Replace-Once $content $old $new 'Hidden-video notice selectors'

# Sanity checks before writing.
$requiredMarkers = @(
    "// @version      2.4.21",
    "id: 'ytpa-review-filter'",
    "const isHiddenOrMissing = item => item.membershipState !== 'confirmed-present';",
    "((hiddenNoticeRefresh || !automatic) && unobserved(items))",
    "yt-page-header-view-model, yt-page-header-renderer"
)
foreach ($marker in $requiredMarkers) {
    if (-not $content.Contains($marker)) {
        throw "Post-patch validation failed: missing marker '$marker'. No output file was written."
    }
}

$outputPath = Join-Path (Get-Location) $outputName
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($outputPath, $content, $utf8NoBom)

$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) {
    & $node.Source --check $outputPath
    if ($LASTEXITCODE -ne 0) {
        Remove-Item -LiteralPath $outputPath -Force
        throw 'Node.js syntax check failed. The generated file was removed.'
    }
    Write-Host 'JavaScript syntax check: PASSED'
} else {
    Write-Warning 'Node.js was not found; the file passed patch-anchor checks but no local JavaScript parser check was run.'
}

Write-Host ''
Write-Host "Created: $outputPath"
Write-Host 'Install this generated .user.js file in Tampermonkey, replacing the older copy.'
'''

path = Path("/mnt/data/yt_playlist_scanner_v2.4.21_patcher.ps1")
path.write_text(ps1, encoding="utf-8")
print(f"Created {path.name} ({path.stat().st_size:,} bytes)")
