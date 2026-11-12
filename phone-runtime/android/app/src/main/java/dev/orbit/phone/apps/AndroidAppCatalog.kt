package dev.orbit.phone.apps

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager

/** 只查询可从桌面启动的应用，不请求 QUERY_ALL_PACKAGES。 */
@Suppress("DEPRECATION")
class AndroidAppCatalog(context: Context) : AppCatalog {
    private val packages = context.packageManager

    override fun directory(): AppDirectory {
        val apps = packages.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
            .map { PhoneApp(it.activityInfo.packageName, it.loadLabel(packages).toString()) }
            .distinctBy { it.packageName }.sortedBy { it.appName }
        val home = packages.resolveActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME), PackageManager.MATCH_DEFAULT_ONLY)
            ?.activityInfo?.packageName?.let { name -> label(name)?.let { PhoneApp(name, it) } }
        return AppDirectory(apps, home)
    }

    override fun label(packageName: String?): String? {
        if (packageName == null) return null
        return try { packages.getApplicationLabel(packages.getApplicationInfo(packageName, 0)).toString() }
        catch (_: PackageManager.NameNotFoundException) { null }
    }
}
