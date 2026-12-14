#include "osmand_offscreen_gl_context.h"

#include <QGuiApplication>
#include <QOpenGLContext>
#include <QOpenGLFunctions>

#include <array>
#include <cstdlib>
#include <iostream>

int main(int argc, char* argv[])
{
    QGuiApplication app(argc, argv);

    OsmAndOffscreenGlContext offscreen;
    QString errorMessage;
    if (!offscreen.initialize(640, 480, errorMessage))
    {
        std::cerr << errorMessage.toStdString() << std::endl;
        return 2;
    }
    if (!offscreen.makeCurrent(errorMessage) || !offscreen.bindFramebuffer(errorMessage))
    {
        std::cerr << errorMessage.toStdString() << std::endl;
        return 3;
    }

    auto* context = QOpenGLContext::currentContext();
    auto* functions = context ? context->functions() : nullptr;
    if (!functions)
    {
        std::cerr << "OpenGL functions are unavailable" << std::endl;
        return 4;
    }

    functions->glViewport(0, 0, 640, 480);
    functions->glClearColor(0.125f, 0.25f, 0.5f, 1.0f);
    functions->glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT);

    QByteArray pixels;
    int width = 0;
    int height = 0;
    int stride = 0;
    if (!offscreen.readRgba(pixels, width, height, stride, errorMessage))
    {
        std::cerr << errorMessage.toStdString() << std::endl;
        return 5;
    }

    const auto pixelOffset = static_cast<qsizetype>(height / 2) * stride + (width / 2) * 4;
    const auto* pixel = reinterpret_cast<const unsigned char*>(pixels.constData() + pixelOffset);
    const auto channelMatches = [](unsigned char actual, int expected)
    {
        return std::abs(static_cast<int>(actual) - expected) <= 1;
    };
    const bool pixelMatches = channelMatches(pixel[0], 32)
        && channelMatches(pixel[1], 64)
        && channelMatches(pixel[2], 128)
        && channelMatches(pixel[3], 255);

    std::cout
        << "Offscreen surface: " << (offscreen.isInitialized() ? "valid" : "invalid") << std::endl
        << "Framebuffer: " << width << "x" << height << std::endl
        << "OpenGL vendor: " << offscreen.openGlVendor().toStdString() << std::endl
        << "OpenGL renderer: " << offscreen.openGlRenderer().toStdString() << std::endl
        << "OpenGL version: " << offscreen.openGlVersion().toStdString() << std::endl
        << "Readback RGBA: " << static_cast<int>(pixel[0]) << ","
        << static_cast<int>(pixel[1]) << "," << static_cast<int>(pixel[2]) << ","
        << static_cast<int>(pixel[3]) << std::endl
        << "Framebuffer readback: " << (pixelMatches ? "ok" : "failed") << std::endl;

    offscreen.releaseFramebuffer();
    offscreen.doneCurrent();
    return pixelMatches ? 0 : 6;
}
