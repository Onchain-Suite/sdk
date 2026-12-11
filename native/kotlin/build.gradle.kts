plugins {
    kotlin("jvm") version "2.0.21"
    `java-library`
}

group = "com.onchainsuite"
version = "0.1.0"

repositories { mavenCentral() }

dependencies {
    api("com.squareup.okhttp3:okhttp:4.12.0")
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.8.1")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")

    testImplementation(kotlin("test"))
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.8.1")
}

kotlin {
    // Java 11 bytecode: loads on Android (minSdk 21+ with desugaring, 26+ without) and any JVM 11+.
    jvmToolchain(17)
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_11) }
    explicitApi()
}

java {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
}

// The live check (examples/livecheck) runs against a real API: ./gradlew liveCheck
sourceSets {
    create("livecheck") {
        kotlin.srcDir("examples/livecheck")
        compileClasspath += sourceSets["main"].output + configurations["runtimeClasspath"]
        runtimeClasspath += output + compileClasspath
    }
}

tasks.register<JavaExec>("liveCheck") {
    description = "Runs the in-app flow against a real API (see examples/livecheck/LiveCheck.kt)."
    classpath = sourceSets["livecheck"].runtimeClasspath
    mainClass.set("com.onchainsuite.inapp.livecheck.LiveCheckKt")
}

tasks.test {
    useJUnitPlatform()
    testLogging { events("passed", "failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}
