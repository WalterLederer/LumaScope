#pragma once

#include <OsmAndCore/QtExtensions.h>

#include <memory>

#include <QByteArray>
#include <QString>
#include <QStringList>

class OsmAndRenderService
{
public:
    OsmAndRenderService();
    ~OsmAndRenderService();

    bool initialize(
        const QStringList& obfPaths,
        const QString& resourcesRoot,
        const QString& stylePath,
        bool nightMode,
        QString& errorMessage);
    bool renderTile(
        int zoom,
        int x,
        int y,
        double deviceScale,
        const QString& outputPath,
        QString& errorMessage);
    bool renderTileRgba(
        int zoom,
        int x,
        int y,
        double deviceScale,
        QByteArray& pixelData,
        int& width,
        int& height,
        int& stride,
        QString& errorMessage);
    bool dumpTileCaptions(int zoom, int x, int y, int limit, QString& errorMessage);
    void shutdown();
    bool initialized() const;

private:
    class Impl;
    std::unique_ptr<Impl> _impl;
};
