package dev.orbit.phone.apps

data class PhoneApp(val packageName: String, val appName: String)
data class AppDirectory(val apps: List<PhoneApp>, val homeApp: PhoneApp?)
interface AppCatalog {
    fun directory(): AppDirectory
    fun label(packageName: String?): String?
}
