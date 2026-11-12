package dev.orbit.phone.rpc

import dev.orbit.phone.apps.AppDirectory
import dev.orbit.phone.apps.PhoneApp
import org.json.JSONArray
import org.json.JSONObject

private fun PhoneApp.toJson() = JSONObject().put("packageName", packageName).put("appName", appName)
fun AppDirectory.toJson(sessionEpoch: String): JSONObject = JSONObject()
    .put("protocolVersion", RuntimeHttpServer.PROTOCOL_VERSION).put("sessionEpoch", sessionEpoch)
    .put("apps", JSONArray(apps.map { it.toJson() })).put("homeApp", homeApp?.toJson() ?: JSONObject.NULL)

/** HTTP 头使用 ASCII JSON 转义，避免中文应用名在网络头中乱码。 */
fun JSONObject.toHeaderValue(): String = toString().map { char ->
    if (char.code > 127) "\\u" + char.code.toString(16).padStart(4, '0') else char.toString()
}.joinToString("")
