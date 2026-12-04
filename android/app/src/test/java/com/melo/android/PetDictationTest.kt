package com.melo.android
import com.melo.android.pet.PetDictation
import org.junit.Assert.*
import org.junit.Test
class PetDictationTest {
    @Test fun providerFinalIsOnlyASegmentAndCannotEndTheUsersDictation() {
        val d = PetDictation(); val first = d.begin()!!
        d.partial(first, "播放"); assertTrue(d.end(first, "播放哔哩哔哩")); assertFalse(d.finishing)
        val next = d.begin()!!; d.partial(next, "里的品金庸"); assertEquals("播放哔哩哔哩 里的品金庸", d.text)
        assertFalse(d.end(first, "old duplicate")); assertFalse(d.partial(first, "old partial"))
        d.finish(); assertTrue(d.end(next, "里的品金庸第二集")); assertNull(d.begin())
        assertEquals("播放哔哩哔哩 里的品金庸第二集", d.text)
    }
    @Test fun providerSegmentsAndPausePreserveTextWithoutDuplicatingTheFinal() {
        val d = PetDictation(); val id = d.begin()!!
        d.segment(id, "解释B站"); d.partial(id, "和YouTube的区别"); d.end(id, "")
        assertEquals("解释B站 和YouTube的区别", d.text)
        d.resume(); val next = d.begin()!!; d.end(next, "谢谢"); d.finish()
        assertEquals("解释B站 和YouTube的区别 谢谢", d.text)
    }
}
