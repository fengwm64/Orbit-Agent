package dev.orbit.phone.rpc

import dev.orbit.phone.apps.*

object FakeAppCatalog : AppCatalog {
    override fun directory() = AppDirectory(listOf(PhoneApp("test", "测试应用")), PhoneApp("test.home", "测试桌面"))
    override fun label(packageName: String?) = when (packageName) {
        "test" -> "测试应用"
        "test.home" -> "测试桌面"
        else -> null
    }
}
