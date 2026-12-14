#include "osmand_hillshade_service.h"

#include <atomic>

#include <QFileInfo>
#include <QSqlDatabase>
#include <QSqlError>
#include <QSqlQuery>
#include <QThread>

bool OsmAndHillshadeService::readTilePng(
    const QString& databasePath,
    int zoom,
    int x,
    int y,
    int source,
    QByteArray& pngData,
    QString& errorMessage)
{
    pngData.clear();
    if (!QFileInfo::exists(databasePath))
    {
        errorMessage = QStringLiteral("Hillshade database does not exist: %1").arg(databasePath);
        return false;
    }

    static std::atomic<quint64> connectionCounter{0};
    const auto threadId = reinterpret_cast<quintptr>(QThread::currentThreadId());
    const auto connectionName = QStringLiteral("lumascope_hillshade_%1_%2")
        .arg(threadId, 0, 16)
        .arg(connectionCounter.fetch_add(1, std::memory_order_relaxed));

    {
        auto database = QSqlDatabase::addDatabase(QStringLiteral("QSQLITE"), connectionName);
        database.setDatabaseName(databasePath);
        database.setConnectOptions(QStringLiteral("QSQLITE_OPEN_READONLY"));
        if (!database.open())
        {
            errorMessage = QStringLiteral("Unable to open Hillshade SQLite database read-only: %1")
                .arg(database.lastError().text());
            database.close();
        }
        else
        {
            QSqlQuery query(database);
            query.prepare(QStringLiteral(
                "SELECT image FROM tiles WHERE z = :z AND x = :x AND y = :y AND s = :s LIMIT 1"));
            query.bindValue(QStringLiteral(":z"), zoom);
            query.bindValue(QStringLiteral(":x"), x);
            query.bindValue(QStringLiteral(":y"), y);
            query.bindValue(QStringLiteral(":s"), source);

            if (!query.exec())
            {
                errorMessage = QStringLiteral("Hillshade tile query failed: %1").arg(query.lastError().text());
            }
            else if (!query.next())
            {
                errorMessage = QStringLiteral("Hillshade tile not found for z=%1, x=%2, y=%3, s=%4")
                    .arg(zoom).arg(x).arg(y).arg(source);
            }
            else
            {
                pngData = query.value(0).toByteArray();
                static const QByteArray pngSignature = QByteArray::fromHex("89504e470d0a1a0a");
                if (pngData.size() < 8 || pngData.left(8) != pngSignature)
                {
                    pngData.clear();
                    errorMessage = QStringLiteral("Hillshade tile payload is not a PNG image");
                }
            }

            query.finish();
            database.close();
        }
    }

    QSqlDatabase::removeDatabase(connectionName);
    return !pngData.isEmpty();
}
