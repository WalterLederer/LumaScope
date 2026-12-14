#include <QGuiApplication>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLFramebufferObject>
#include <QOpenGLFunctions>
#include <QSurfaceFormat>

#include <algorithm>
#include <cstdlib>
#include <array>
#include <iostream>

int main(int argc, char* argv[])
{
    QGuiApplication app(argc, argv);

    auto format = QSurfaceFormat::defaultFormat();
    format.setRenderableType(QSurfaceFormat::OpenGL);
    if (format.majorVersion() < 3)
    {
        format.setVersion(3, 3);
        format.setProfile(QSurfaceFormat::CoreProfile);
    }
    format.setDepthBufferSize(std::max(24, format.depthBufferSize()));
    format.setStencilBufferSize(std::max(8, format.stencilBufferSize()));
    format.setAlphaBufferSize(std::max(8, format.alphaBufferSize()));

    QOffscreenSurface surface;
    surface.setFormat(format);
    surface.create();
    if (!surface.isValid())
    {
        std::cerr << "Failed to create QOffscreenSurface" << std::endl;
        return 2;
    }

    QOpenGLContext context;
    context.setFormat(surface.format());
    if (!context.create())
    {
        std::cerr << "Failed to create QOpenGLContext" << std::endl;
        return 3;
    }
    if (!context.makeCurrent(&surface))
    {
        std::cerr << "Failed to make the offscreen OpenGL context current" << std::endl;
        return 4;
    }

    auto* functions = context.functions();
    if (!functions)
    {
        std::cerr << "OpenGL functions are unavailable" << std::endl;
        context.doneCurrent();
        return 5;
    }

    constexpr int width = 640;
    constexpr int height = 480;
    QOpenGLFramebufferObjectFormat framebufferFormat;
    framebufferFormat.setAttachment(QOpenGLFramebufferObject::CombinedDepthStencil);
    framebufferFormat.setInternalTextureFormat(GL_RGBA8);
    QOpenGLFramebufferObject framebuffer(width, height, framebufferFormat);
    if (!framebuffer.isValid() || !framebuffer.bind())
    {
        std::cerr << "Failed to create or bind the offscreen framebuffer" << std::endl;
        context.doneCurrent();
        return 6;
    }

    functions->glViewport(0, 0, width, height);
    functions->glClearColor(0.125f, 0.25f, 0.5f, 1.0f);
    functions->glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT);

    std::array<unsigned char, 4> pixel{};
    functions->glReadPixels(width / 2, height / 2, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, pixel.data());
    functions->glFinish();

    const auto* vendor = reinterpret_cast<const char*>(functions->glGetString(GL_VENDOR));
    const auto* renderer = reinterpret_cast<const char*>(functions->glGetString(GL_RENDERER));
    const auto* version = reinterpret_cast<const char*>(functions->glGetString(GL_VERSION));

    // Normalized floating-point clear values can quantize one step lower
    // when converted to 8-bit channels (0.5 -> 127 on some drivers).
    const auto channelMatches = [](unsigned char actual, int expected)
    {
        return std::abs(static_cast<int>(actual) - expected) <= 1;
    };
    const bool pixelMatches = channelMatches(pixel[0], 32)
        && channelMatches(pixel[1], 64)
        && channelMatches(pixel[2], 128)
        && channelMatches(pixel[3], 255);
    std::cout
        << "Offscreen surface: valid" << std::endl
        << "Framebuffer: " << width << "x" << height << std::endl
        << "OpenGL vendor: " << (vendor ? vendor : "unknown") << std::endl
        << "OpenGL renderer: " << (renderer ? renderer : "unknown") << std::endl
        << "OpenGL version: " << (version ? version : "unknown") << std::endl
        << "Readback RGBA: " << static_cast<int>(pixel[0]) << ","
        << static_cast<int>(pixel[1]) << "," << static_cast<int>(pixel[2]) << ","
        << static_cast<int>(pixel[3]) << std::endl
        << "Framebuffer readback: " << (pixelMatches ? "ok" : "failed") << std::endl;

    framebuffer.release();
    context.doneCurrent();
    return pixelMatches ? 0 : 7;
}
