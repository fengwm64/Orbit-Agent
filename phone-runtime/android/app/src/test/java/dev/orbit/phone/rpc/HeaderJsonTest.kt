package dev.orbit.phone.rpc

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class HeaderJsonTest {
    @Test fun nonAsciiNamesAreLosslessAsciiInScreenshotHeaders() {
        val encoded = JSONObject().put("appName", "小红书🌍").toHeaderValue()
        assertTrue(encoded.all { it.code <= 127 })
        assertEquals("小红书🌍", JSONObject(encoded).getString("appName"))
    }
}
