#include "osmand_offscreen_gl_context.h"

#include <algorithm>
#include <memory>

#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLFramebufferObject>
#include <QOpenGLFunctions>
#include <QSurfaceFormat>
#include <QThread>

class OsmAndOffscreenGlContext::Impl
{
public:
    std::unique_ptr<QOffscreenSurface> surface;
    std::unique_ptr<QOpenGLContext> context;
    std::unique_ptr<QOpenGLFramebufferObject> framebuffer;
    QThread* ownerThread = nullptr;

    bool onOwnerThread(QString& errorMessage) const
    {
        if (ownerThread && QThread::currentThread() == ownerThread)
            return true;
        errorMessage = QStringLiteral("Offscreen OpenGL operation must run on its owning thread");
        return false;
    }
};

OsmAndOffscreenGlContext::OsmAndOffscreenGlContext()
    : _impl(std::make_unique<Impl>())
{
}

OsmAndOffscreenGlContext::~OsmAndOffscreenGlContext()
{
    if (!_impl || !_impl->context || QThread::currentThread() != _impl->ownerThread)
        return;

    const bool wasCurrent = QOpenGLContext::currentContext() == _impl->context.get();
    if (!wasCurrent && _impl->surface)
        _impl->context->makeCurrent(_impl->surface.get());
    _impl->framebuffer.reset();
    if (QOpenGLContext::currentContext() == _impl->context.get())
        _impl->context->doneCurrent();
    _impl->context.reset();
    _impl->surface.reset();
}

bool OsmAndOffscreenGlContext::initialize(int width, int height, QString& errorMessage)
{
    if (_impl->context)
    {
        errorMessage = QStringLiteral("Offscreen OpenGL context is already initialized");
        return false;
    }
    if (width < 1 || height < 1)
    {
        errorMessage = QStringLiteral("Offscreen framebuffer dimensions must be positive");
        return false;
    }

    _impl->ownerThread = QThread::currentThread();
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

    _impl->surface = std::make_unique<QOffscreenSurface>();
    _impl->surface->setFormat(format);
    _impl->surface->create();
    if (!_impl->surface->isValid())
    {
        errorMessage = QStringLiteral("Failed to create QOffscreenSurface");
        _impl->surface.reset();
        _impl->ownerThread = nullptr;
        return false;
    }

    _impl->context = std::make_unique<QOpenGLContext>();
    _impl->context->setFormat(_impl->surface->format());
    if (!_impl->context->create())
    {
        errorMessage = QStringLiteral("Failed to create QOpenGLContext");
        _impl->context.reset();
        _impl->surface.reset();
        _impl->ownerThread = nullptr;
        return false;
    }
    if (!_impl->context->makeCurrent(_impl->surface.get()))
    {
        errorMessage = QStringLiteral("Failed to make offscreen OpenGL context current");
        _impl->context.reset();
        _impl->surface.reset();
        _impl->ownerThread = nullptr;
        return false;
    }

    if (!resizeFramebuffer(width, height, errorMessage))
    {
        _impl->context->doneCurrent();
        _impl->context.reset();
        _impl->surface.reset();
        _impl->ownerThread = nullptr;
        return false;
    }
    return true;
}

bool OsmAndOffscreenGlContext::makeCurrent(QString& errorMessage)
{
    if (!_impl->context || !_impl->surface)
    {
        errorMessage = QStringLiteral("Offscreen OpenGL context is not initialized");
        return false;
    }
    if (!_impl->onOwnerThread(errorMessage))
        return false;
    if (QOpenGLContext::currentContext() == _impl->context.get())
        return true;
    if (!_impl->context->makeCurrent(_impl->surface.get()))
    {
        errorMessage = QStringLiteral("Failed to make offscreen OpenGL context current");
        return false;
    }
    return true;
}

void OsmAndOffscreenGlContext::doneCurrent()
{
    if (_impl->context && QThread::currentThread() == _impl->ownerThread
        && QOpenGLContext::currentContext() == _impl->context.get())
        _impl->context->doneCurrent();
}

bool OsmAndOffscreenGlContext::resizeFramebuffer(int width, int height, QString& errorMessage)
{
    if (!_impl->context || !_impl->context->isValid())
    {
        errorMessage = QStringLiteral("Offscreen OpenGL context is not initialized");
        return false;
    }
    if (!_impl->onOwnerThread(errorMessage))
        return false;
    if (width < 1 || height < 1)
    {
        errorMessage = QStringLiteral("Offscreen framebuffer dimensions must be positive");
        return false;
    }
    const bool wasCurrent = QOpenGLContext::currentContext() == _impl->context.get();
    if (!wasCurrent && !makeCurrent(errorMessage))
        return false;

    QOpenGLFramebufferObjectFormat format;
    format.setAttachment(QOpenGLFramebufferObject::CombinedDepthStencil);
    format.setInternalTextureFormat(GL_RGBA8);
    auto framebuffer = std::make_unique<QOpenGLFramebufferObject>(width, height, format);
    if (!framebuffer->isValid())
    {
        errorMessage = QStringLiteral("Failed to create offscreen framebuffer");
        if (!wasCurrent)
            doneCurrent();
        return false;
    }
    _impl->framebuffer = std::move(framebuffer);
    if (!wasCurrent)
        doneCurrent();
    return true;
}

bool OsmAndOffscreenGlContext::bindFramebuffer(QString& errorMessage)
{
    if (!_impl->framebuffer)
    {
        errorMessage = QStringLiteral("Offscreen framebuffer is not initialized");
        return false;
    }
    if (!_impl->onOwnerThread(errorMessage))
        return false;
    if (QOpenGLContext::currentContext() != _impl->context.get())
    {
        errorMessage = QStringLiteral("Offscreen OpenGL context is not current");
        return false;
    }
    if (!_impl->framebuffer->bind())
    {
        errorMessage = QStringLiteral("Failed to bind offscreen framebuffer");
        return false;
    }
    return true;
}

void OsmAndOffscreenGlContext::releaseFramebuffer()
{
    if (_impl->framebuffer && QOpenGLContext::currentContext() == _impl->context.get())
        _impl->framebuffer->release();
}

bool OsmAndOffscreenGlContext::readRgba(
    QByteArray& pixels, int& width, int& height, int& stride, QString& errorMessage) const
{
    pixels.clear();
    width = height = stride = 0;
    if (!_impl->onOwnerThread(errorMessage))
        return false;
    if (!_impl->framebuffer || !_impl->context
        || QOpenGLContext::currentContext() != _impl->context.get())
    {
        errorMessage = QStringLiteral("Offscreen framebuffer must be bound with its context current");
        return false;
    }
    if (!_impl->framebuffer->isBound())
    {
        errorMessage = QStringLiteral("Offscreen framebuffer is not bound");
        return false;
    }

    width = _impl->framebuffer->width();
    height = _impl->framebuffer->height();
    stride = width * 4;
    pixels.resize(stride * height);
    auto* functions = _impl->context->functions();
    functions->glPixelStorei(GL_PACK_ALIGNMENT, 1);
    functions->glReadPixels(0, 0, width, height, GL_RGBA, GL_UNSIGNED_BYTE, pixels.data());
    functions->glFinish();
    return !pixels.isEmpty();
}

bool OsmAndOffscreenGlContext::isInitialized() const
{
    return _impl->context && _impl->context->isValid()
        && _impl->surface && _impl->surface->isValid();
}

QString OsmAndOffscreenGlContext::openGlVendor() const
{
    if (!_impl->context || QOpenGLContext::currentContext() != _impl->context.get())
        return {};
    const auto* value = _impl->context->functions()->glGetString(GL_VENDOR);
    return value ? QString::fromLatin1(reinterpret_cast<const char*>(value)) : QString();
}

QString OsmAndOffscreenGlContext::openGlRenderer() const
{
    if (!_impl->context || QOpenGLContext::currentContext() != _impl->context.get())
        return {};
    const auto* value = _impl->context->functions()->glGetString(GL_RENDERER);
    return value ? QString::fromLatin1(reinterpret_cast<const char*>(value)) : QString();
}

QString OsmAndOffscreenGlContext::openGlVersion() const
{
    if (!_impl->context || QOpenGLContext::currentContext() != _impl->context.get())
        return {};
    const auto* value = _impl->context->functions()->glGetString(GL_VERSION);
    return value ? QString::fromLatin1(reinterpret_cast<const char*>(value)) : QString();
}
