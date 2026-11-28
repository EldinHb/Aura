package dev.aura.android.ui.session

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/** A list state that opens at the end of its items: the latest of a transcript, with no jump to get there. */
fun latestListState(): LazyListState = LazyListState(END_INDEX, END_OFFSET)

/** Past the end, which the list clamps to its last item's bottom. */
private const val END_INDEX = 1_000_000
private const val END_OFFSET = 1_000_000

/**
 * Whether a transcript follows its end, decided by the user's scrolling alone.
 *
 * It follows from the start. Any scroll of the user's towards older entries,
 * a drag or a fling, stops it at once; it follows again only when a scroll of
 * the user's ends with the list strictly at its end, or when they jump there.
 * A scroll towards newer entries alone never stops it.
 * What the list does by itself (growing as a reply streams, rows changing
 * height, a reload) never changes it: a layout that happens to be at or near
 * the end at some moment is no reason to pull the user back down.
 */
@Stable
class FollowRule {
    /** Whether the end is followed. */
    var pinned by mutableStateOf(true)
        private set

    private var userScrolled = false

    /** The user scrolled, by drag or fling; [towardOlder] when up through the transcript. */
    fun userScrolled(towardOlder: Boolean) {
        userScrolled = true
        if (towardOlder) pinned = false
    }

    /** A scroll ended; [atEnd] when the last entry is wholly in view. Only the user's scrolls count. */
    fun settled(atEnd: Boolean) {
        if (!userScrolled) return
        userScrolled = false
        if (atEnd) pinned = true
    }

    /** The user asked for the latest. */
    fun jumped() {
        userScrolled = false
        pinned = true
    }

    /** Whether to move the list to its end now: followed, not mid-scroll, and the end out of view. */
    fun shouldFollow(scrolling: Boolean, behind: Boolean): Boolean = pinned && !scrolling && behind
}

/**
 * Keeps a transcript (top to bottom, the latest last) at its end while the
 * user follows it ([FollowRule]), and counts what came while they read further up.
 *
 * A top-down list keeps what is on screen where it is when items below it
 * grow, so reading further up while a reply streams in, nothing moves. While
 * following, whenever a reply or a new entry leaves the bottom out of view,
 * the end is asked for again, applied in the next layout without animation.
 * [connection] must be on the list, to see the user's scrolls.
 */
@Stable
class FollowLatest internal constructor(val list: LazyListState, private val scope: CoroutineScope) {
    internal val rule = FollowRule()

    /** Whether to offer the way back to the latest: not following, and the end out of view. */
    val behind: Boolean by derivedStateOf { !rule.pinned && list.canScrollForward }

    private var seen by mutableIntStateOf(-1)
    private var count by mutableIntStateOf(0)

    /** Entries that came since the user scrolled away from the latest. */
    val unread: Int get() = if (seen < 0) 0 else (count - seen).coerceAtLeast(0)

    /** Sees the user's scrolls: the list passes its drags and flings through it before scrolling. */
    val connection = object : NestedScrollConnection {
        override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
            // Top to bottom: content moving down (y > 0) brings older entries into view.
            if (available.y != 0f) rule.userScrolled(towardOlder = available.y > 0f)
            return Offset.Zero
        }
    }

    /** Back to the latest, and following it again. */
    fun jump() {
        rule.jumped()
        seen = count
        scope.launch { list.scrollToItem(lastIndex(), END_OFFSET) }
    }

    private fun lastIndex() = (list.layoutInfo.totalItemsCount - 1).coerceAtLeast(0)

    /** Called with the transcript's number of entries on every change. */
    @Composable
    fun Track(count: Int) {
        this.count = count
        LaunchedEffect(count) { if (rule.pinned) seen = count }
    }

    internal suspend fun run() = coroutineScope {
        launch {
            snapshotFlow { list.isScrollInProgress }.collect { scrolling ->
                if (!scrolling) {
                    rule.settled(atEnd = !list.canScrollForward)
                    if (rule.pinned) seen = count
                }
            }
        }
        // Strictly at the end, not just near it: the last line is never left under the composer.
        snapshotFlow { rule.shouldFollow(list.isScrollInProgress, list.canScrollForward) }
            .distinctUntilChanged()
            .collect { follow -> if (follow) list.requestScrollToItem(lastIndex(), END_OFFSET) }
    }
}

/**
 * The [FollowLatest] of the transcript shown under [key] (a session, or a
 * worker's tab): each opens at its latest once, and keeps where the user left
 * it when they come back to it, through reloads and tab switches.
 */
@Composable
fun rememberFollowLatest(key: String): FollowLatest {
    val scope = rememberCoroutineScope()
    val all = remember { HashMap<String, FollowLatest>() }
    val follow = all.getOrPut(key) { FollowLatest(latestListState(), scope) }
    LaunchedEffect(follow) { follow.run() }
    return follow
}
