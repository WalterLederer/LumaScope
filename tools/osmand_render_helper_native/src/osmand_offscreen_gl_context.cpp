#include "osmand_offscreen_gl_context.h"

#include <algorithm>
#include <memory>

#include <QCoreApplication>
#include <QGuiApplication>
#include <QOffscreenSurface>
#include <QOpenGLContext>
#include <QOpenGLFramebufferObject>
#include <QOpenGLFunctions>
#include <QSurfaceFormat>
#include <QThread>

class OsmAndOffscreenGlContext::Impl
{
public:
    QOffscreenSurface* surface = nullptr;
    QThread* surfaceThread = nullptr;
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
    if (!_impl)
        return;

    if (_impl->context && QThread::currentThread() == _impl->ownerThread)
    {
        QString ignored;
        destroyContext(ignored);
    }

    if (_impl->surface)
    {
        if (QThread::currentThread() == _impl->surfaceThread)
        {
            _impl->surface->destroy();
            delete _impl->surface;
        }
        else
        {
            // Defer QObject destruction to the GUI thread that created the surface.
            _impl->surface->deleteLater();
        }
        _impl->surface = nullptr;
    }
}

bool OsmAndOffscreenGlContext::createSurface(QString& errorMessage)
{
    if (_impl->surface)
    {
        errorMessage = QStringLiteral("Offscreen surface is already created");
        return false;
    }
    auto* application = qobject_cast<QGuiApplication*>(QCoreApplication::instance());
    if (!application || QThread::currentThread() != application->thread())
    {
        errorMessage = QStringLiteral("QOffscreenSurface must be created on the QGuiApplication thread");
        return false;
    }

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

    auto* surface = new QOffscreenSurface();
    surface->setFormat(format);
    surface->create();
    if (!surface->isValid())
    {
        errorMessage = QStringLiteral("Failed to create QOffscreenSurface");
        surface->destroy();
        delete surface;
        return false;
    }

    _impl->surface = surface;
    _impl->surfaceThread = QThread::currentThread();
    return true;
}

bool OsmAndOffscreenGlContext::initializeContext(int width, int height, QString& errorMessage)
{
    if (!_impl->surface || !_impl->surface->isValid())
    {
        errorMessage = QStringLiteral("Offscreen surface must be created before the OpenGL context");
        return false;
    }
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
    auto context = std::make_unique<QOpenGLContext>();
    context->setFormat(_impl->surface->format());
    if (!context->create())
    {
        errorMessage = QStringLiteral("Failed to create QOpenGLContext");
        _impl->ownerThread = nullptr;
        return false;
    }
    if (!context->makeCurrent(_impl->surface))
    {
        errorMessage = QStringLiteral("Failed to make offscreen OpenGL context current");
        _impl->ownerThread = nullptr;
        return false;
    }

    _impl->context = std::move(context);
    if (!resizeFramebuffer(width, height, errorMessage))
    {
        _impl->context->doneCurrent();
        _impl->context.reset();
        _impl->ownerThread = nullptr;
        return false;
    }
    return true;
}

bool OsmAndOffscreenGlContext::destroyContext(QString& errorMessage)
{
    if (!_impl->context)
    {
        _impl->ownerThread = nullptr;
        return true;
    }
    if (!_impl->onOwnerThread(errorMessage))
        return false;

    if (QOpenGLContext::currentContext() != _impl->context.get())
    {
        if (!_impl->surface || !_impl->context->makeCurrent(_impl->surface))
        {
            errorMessage = QStringLiteral("Failed to make offscreen OpenGL context current for destruction");
            return false;
        }
    }

    _impl->framebuffer.reset();
    if (QOpenGLContext::currentContext() == _impl->context.get())
        _impl->context->doneCurrent();
    _impl->context.reset();
    _impl->ownerThread = nullptr;
    return true;
}

bool OsmAndOffscreenGlContext::destroySurface(QString& errorMessage)
{
    if (!_impl->surface)
        return true;
    if (QThread::currentThread() != _impl->surfaceThread)
    {
        errorMessage = QStringLiteral("QOffscreenSurface must be destroyed on its creating GUI thread");
        return false;
    }
    if (_impl->context)
    {
        errorMessage = QStringLiteral("OpenGL context must be destroyed before its offscreen surface");
        return false;
    }

    _impl->surface->destroy();
    delete _impl->surface;
    _impl->surface = nullptr;
    _impl->surfaceThread = nullptr;
    return true;
}

bool OsmAndOffscreenGlContext::hasSurface() const
{
    return _impl && _impl->surface && _impl->surface->isValid();
}

bool OsmAndOffscreenGlContext::initialize(int width, int height, QString& errorMessage)
{
    if (!createSurface(errorMessage))
        return false;
    if (initializeContext(width, height, errorMessage))
        return true;

    QString cleanupError;
    destroySurface(cleanupError);
    return false;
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
    if (!_impl->context->makeCurrent(_impl->surface))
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
