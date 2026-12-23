import org.gradle.api.file.FileSystemOperations
import javax.inject.Inject

plugins {
    id("com.android.application")
}

// The version comes from the release tag (packaging/build_android.sh passes -PalbumistVersion=0.4.0 for v0.4.0). versionCode must grow
// with every release or Android refuses the update, so it is derived from the version: 0.4.0 -> 4000, 1.2.3 -> 1002003.
val albumistVersion: String = providers.gradleProperty("albumistVersion").getOrElse("0.0.0-dev")

fun versionCodeOf(version: String): Int {
    val m = Regex("""^(\d+)\.(\d+)\.(\d+)""").find(version) ?: return 1
    val (major, minor, patch) = m.destructured.toList().map { it.toInt() }
    require(major < 2000 && minor < 1000 && patch < 1000) { "albumistVersion out of range: $version" }
    return maxOf(1, major * 1_000_000 + minor * 1_000 + patch)
}

// Release signing from the environment (packaging/build_android.sh sets it from the key folder on the maintainer's Mac).
// Without ALBUMIST_KEYSTORE the release build is signed with the local debug key: fine for testing, but such an APK
// cannot be updated in place by a properly signed one (Android requires the same key), so build_android.sh refuses any
// certificate other than the release key's.
fun env(name: String): String? = System.getenv(name)?.takeIf { it.isNotBlank() }
val releaseKeystore: String? = env("ALBUMIST_KEYSTORE")

android {
    namespace = "io.github.negrutlaurentiu.albumist"
    compileSdk = 37

    defaultConfig {
        applicationId = "io.github.negrutlaurentiu.albumist"
        minSdk = 26
        targetSdk = 37
        versionCode = versionCodeOf(albumistVersion)
        versionName = albumistVersion
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storePassword = env("ALBUMIST_KEYSTORE_PASSWORD") ?: error("ALBUMIST_KEYSTORE_PASSWORD is not set")
                keyAlias = env("ALBUMIST_KEY_ALIAS") ?: error("ALBUMIST_KEY_ALIAS is not set")
                keyPassword = env("ALBUMIST_KEY_PASSWORD") ?: error("ALBUMIST_KEY_PASSWORD is not set")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName(if (releaseKeystore != null) "release" else "debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    // No Google-encrypted dependency report in the APK signing block: the APK carries only what is listed here.
    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
}

dependencies {
    implementation("androidx.activity:activity:1.13.0")
    implementation("androidx.core:core:1.19.1")
    implementation("androidx.webkit:webkit:1.18.0")
    testImplementation("junit:junit:4.13.2")
}

/**
 * Copies the phone app (mobile/app/) into the APK's assets under app/, so the APK serves every file itself and works
 * offline from the first launch. sw.js is left out on purpose: the service worker exists to cache the PWA for offline
 * use, which the APK does not need, and a worker cache-first shell would keep serving the previous version's files
 * after an APK update. Without the file, app.js's registration fails quietly and the WebView loads the bundled files.
 */
abstract class BundleWebApp : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val webApp: DirectoryProperty

    @get:OutputDirectory
    abstract val outputDir: DirectoryProperty

    @get:Inject
    abstract val files: FileSystemOperations

    @TaskAction
    fun bundle() {
        if (!webApp.file("index.html").get().asFile.isFile) {
            throw GradleException("${webApp.get().asFile}/index.html is missing: the APK would have no app to show")
        }
        files.sync {
            from(webApp)
            into(outputDir.dir("app"))
            exclude("sw.js", "**/.DS_Store", "**/*.map")
        }
    }
}

androidComponents {
    onVariants { variant ->
        val task = tasks.register<BundleWebApp>("bundle${variant.name.replaceFirstChar { it.uppercase() }}WebApp") {
            webApp.set(rootProject.layout.projectDirectory.dir("../app"))
        }
        variant.sources.assets?.addGeneratedSourceDirectory(task, BundleWebApp::outputDir)
    }
}
