# webapp_api

FROM perl-base:1.0

LABEL maintainer="Kristoffer Ek <stoffer@skulp.net>"

WORKDIR /app
COPY webapp_api/api.pl /app/api.pl
COPY perl /app/lib

ENV PERL5LIB=/app/lib
EXPOSE 3000
CMD ["perl", "/app/api.pl"]
