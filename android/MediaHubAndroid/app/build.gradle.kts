import java.io.File
import java.util.Properties

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.compose.compiler)
}

val keystorePropsFile = File(System.getProperty("user.home"), ".config/mediahub-android/keystore.properties")
val keystoreProps = Properties().apply {
  if (keystorePropsFile.exists()) {
    keystorePropsFile.inputStream().use { load(it) }
  }
}

android {
  namespace = "dev.mediahub.android"
  compileSdk = 36

  defaultConfig {
    applicationId = "dev.mediahub.android"
    minSdk = 33
    targetSdk = 36
    versionCode = 1
    versionName = "4.3.0"
  }

  signingConfigs {
    create("mediahub") {
      if (keystorePropsFile.exists()) {
        storeFile = File(keystoreProps.getProperty("storeFile"))
        storePassword = keystoreProps.getProperty("storePassword")
        keyAlias = keystoreProps.getProperty("keyAlias")
        keyPassword = keystoreProps.getProperty("keyPassword")
      }
    }
  }

  buildTypes {
    debug {
      if (keystorePropsFile.exists()) {
        signingConfig = signingConfigs.getByName("mediahub")
      }
    }
    release {
      // Shipped build: not debuggable, R8-shrunk and resource-shrunk. scripts/build-android.sh builds this
      // variant by default; BUILD_VARIANT=debug is for development only.
      isDebuggable = false
      isMinifyEnabled = true
      isShrinkResources = true
      // Pixel phones are arm64-v8a. Pass -Pmediahub.allAbis=true to keep every ABI (e.g. an x86_64 emulator).
      if (project.findProperty("mediahub.allAbis")?.toString() != "true") {
        ndk {
          abiFilters += "arm64-v8a"
        }
      }
      if (keystorePropsFile.exists()) {
        signingConfig = signingConfigs.getByName("mediahub")
      }
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }

  buildFeatures {
    compose = true
    aidl = false
    buildConfig = true
    shaders = false
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }
}

kotlin {
  jvmToolchain(21)
}

dependencies {
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)

  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.activity.compose)
  implementation(libs.kotlinx.coroutines.android)

  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.material3)
  // Core icons only; the few extended icons the app uses are vector drawables in res/drawable.
  implementation(libs.androidx.compose.material.icons.core)
  debugImplementation(libs.androidx.compose.ui.tooling)

  // Native hardware-accelerated ExoPlayer + FFmpeg audio codecs (AC3/EAC3/DTS/TrueHD/FLAC) + OkHttp direct streaming + MediaSession
  implementation(libs.media3.exoplayer)
  implementation(libs.media3.ui)
  implementation(libs.media3.session)
  implementation(libs.media3.datasource.okhttp)
  implementation(libs.media3.ffmpeg.decoder)
  implementation(libs.okhttp)
}
