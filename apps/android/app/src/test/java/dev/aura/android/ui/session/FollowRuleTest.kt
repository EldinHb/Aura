package dev.aura.android.ui.session

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FollowRuleTest {
    @Test
    fun `it follows from the start, while the list is not scrolling`() {
        val rule = FollowRule()
        assertTrue(rule.shouldFollow(scrolling = false, behind = true))
        assertFalse(rule.shouldFollow(scrolling = false, behind = false))
        assertFalse(rule.shouldFollow(scrolling = true, behind = true))
    }

    @Test
    fun `any scroll up stops following at once, before the scroll ends`() {
        val rule = FollowRule()
        rule.userScrolled(towardOlder = true)
        assertFalse(rule.pinned)
        assertFalse(rule.shouldFollow(scrolling = false, behind = true))
    }

    @Test
    fun `a short flick that ends near (not at) the end does not pull the user back`() {
        val rule = FollowRule()
        rule.userScrolled(towardOlder = true)
        // Between the drag and its fling the list stops for a frame, a few pixels above the end.
        rule.settled(atEnd = false)
        rule.userScrolled(towardOlder = true)
        rule.settled(atEnd = false)
        assertFalse(rule.shouldFollow(scrolling = false, behind = true))
    }

    @Test
    fun `the list growing or reloading while the user reads does not decide for them`() {
        val rule = FollowRule()
        rule.userScrolled(towardOlder = true)
        rule.settled(atEnd = false)
        // A scroll the user did not make (a reload, the jump's own scroll) ending at the end.
        rule.settled(atEnd = true)
        assertFalse(rule.pinned)
    }

    @Test
    fun `it follows again when the user scrolls back to the end, or jumps there`() {
        val rule = FollowRule()
        rule.userScrolled(towardOlder = true)
        rule.settled(atEnd = false)
        rule.userScrolled(towardOlder = false)
        rule.settled(atEnd = true)
        assertTrue(rule.pinned)

        rule.userScrolled(towardOlder = true)
        rule.settled(atEnd = false)
        rule.jumped()
        assertTrue(rule.shouldFollow(scrolling = false, behind = true))
    }

    @Test
    fun `scrolling down without reaching the end keeps it unfollowed`() {
        val rule = FollowRule()
        rule.userScrolled(towardOlder = true)
        rule.settled(atEnd = false)
        rule.userScrolled(towardOlder = false)
        rule.settled(atEnd = false)
        assertFalse(rule.pinned)
    }

    @Test
    fun `a scroll towards newer entries alone does not stop following`() {
        val rule = FollowRule()
        // A drag down at the end while a reply grows: it may end a pixel short of the new end.
        rule.userScrolled(towardOlder = false)
        rule.settled(atEnd = false)
        assertTrue(rule.pinned)
    }
}
