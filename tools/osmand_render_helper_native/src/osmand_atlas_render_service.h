#pragma once

#include <memory>

#include <QByteArray>
#include <QString>
#include <QStringList>

enum class OsmAndAtlasRenderMode
{
    Normal,
    NoLabels,
    LabelsOnly
};

class OsmAndAtlasRenderService final
{
public:
    OsmAndAtlasRenderService();
    ~OsmAndAtlasRenderService();

    OsmAndAtlasRenderService(const OsmAndAtlasRenderService&) = delete;
    OsmAndAtlasRenderService& operator=(const OsmAndAtlasRenderService&) = delete;

    bool createSurface(QString& errorMessage);
    bool destroySurface(QString& errorMessage);
    bool initialize(
        const QString& resourcesRoot,
        const QString& styleFile,
        const QStringList& obfFiles,
        int width,
        int height,
        QString& errorMessage);
    bool resize(int width, int height, QString& errorMessage);
    bool setActiveObfMaps(const QStringList& obfFiles, QString& errorMessage);
    bool setActiveObfMap(const QString& obfFile, QString& errorMessage);
    bool setRenderMode(OsmAndAtlasRenderMode mode, QString& errorMessage);
    bool render(
        double longitude,
        double latitude,
        double zoom,
        QByteArray& rgba,
        int& width,
        int& height,
        int& stride,
        QString& errorMessage,
        QString& alphaDiagnostics,
        int timeoutMs = 30000,
        double detailZoom = 0.0,
        int outputWidth = 0,
        int outputHeight = 0);
    void shutdown();
    bool isInitialized() const;
    int shutdownStage() const;

private:
    class Impl;
    std::unique_ptr<Impl> _impl;
};
