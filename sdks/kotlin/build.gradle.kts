import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    kotlin("jvm") version "2.0.21"
    `java-library`
}

group = "com.onchainsuite"
version = "0.1.0"

repositories { mavenCentral() }

dependencies {
    // JSON is the one thing the JDK lacks. Runtime API only, no compiler plugin.
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")
    testImplementation(kotlin("test"))
}

kotlin {
    jvmToolchain(17)
    compilerOptions { jvmTarget.set(JvmTarget.JVM_11) }
    explicitApi()
}

java {
    sourceCompatibility = JavaVersion.VERSION_11
    targetCompatibility = JavaVersion.VERSION_11
}

sourceSets {
    create("liveCheck") {
        kotlin.srcDir("examples/live_check")
        compileClasspath += sourceSets.main.get().output + configurations.runtimeClasspath.get()
        runtimeClasspath += output + compileClasspath
    }
}

tasks.register<JavaExec>("liveCheck") {
    description = "Runs examples/live_check against a real API (see the file's header)."
    classpath = sourceSets["liveCheck"].runtimeClasspath
    mainClass.set("com.onchainsuite.livecheck.LiveCheckKt")
}

tasks.test {
    useJUnitPlatform()
    // CI runs the tests on the oldest and newest supported JDKs: -PtestJava=11
    (findProperty("testJava") as String?)?.let { v ->
        javaLauncher.set(javaToolchains.launcherFor { languageVersion.set(JavaLanguageVersion.of(v.toInt())) })
    }
    testLogging { events("failed"); exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL }
}
